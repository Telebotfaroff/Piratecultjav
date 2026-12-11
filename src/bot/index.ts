import { randomBytes } from 'node:crypto';
import type { Express } from 'express';
import { Telegraf, Markup } from 'telegraf';
import { config, isAdmin } from '../config.ts';
import { normalizeCode, extractCodes, extractVideoIdFromStartPayload, cleanActressList, cleanTitle } from '../services/code.ts';
import { searchVideos, getVideoById, getVideoByCode, upsertVideoFromProvider, countVideos, listVideosWithoutThumbnail, updateVideoMetadata, updateVideoThumbnailByCode, deleteVideo, updateVideoStatus } from '../services/videos.ts';
import { createIndexJob, countJobs, getRecentJobs, retryJob } from '../services/indexJobs.ts';
import { upsertUser, isUserBlocked, setUserBlocked, countUsers, getBroadcastRecipientPage, getUser, getUserDashboard, getReferralLeaderboard, redeemPromoCode, createPromoCode, listPremiumPayments, listPromoCodes, setPromoCodeActive, consumeVideoDownload, refundVideoDownload, getDownloadQuotaSettings, setDownloadQuotaSettings, registerReferral, completeReferral, setUserPlan } from '../services/users.ts';
import { checkUserForceSub, getAllForceSubChannels, upsertForceSubChannel, updateForceSubChannel, deleteForceSubChannel, createForceSubInviteLink } from '../services/forceSub.ts';
import { getAdminSession, setAdminSession, clearAdminSession } from '../services/adminSessions.ts';
import { javtifulProvider } from '../providers/javtiful/index.ts';
import { recordMissedCode, listMissedCodes, removeMissedCode } from '../services/missedCodes.ts';
import { sendDumpVideoToUser, storeThumbnailInDumpChannel } from '../services/dump.ts';
import { installMessageDeleteTimer } from '../services/messageDeleteTimer.ts';
import { getSetting, setSetting } from '../services/settings.ts';
import { addDeliveryBot, getDeliveryBots, getActiveDeliveryBot, getActiveDeliveryBotId, selectDeliveryBot, replaceActiveDeliveryBot, removeDeliveryBot } from '../services/deliveryBots.ts';
import { classifyTelegramError, isRetryableTelegramError, withTelegramRetry } from '../services/telegramErrors.ts';
import { recordVideoDeliveryEvent, getVideoDeliveryAnalytics } from '../services/videoAnalytics.ts';
import { deliverVideoToUser, downloadAllSearchResults, launchDownloadAllSearchResults, showAdminVideoEditMenu, sendReferralLeaderboard, sendUserPlan, sendReferralInfo, escapeHtml, handleSearchQuery, deliverMediaPartGroup, showForceSubAdminMenu, showAdminSettings, formatTimer } from './helpers.ts';
import { registerPaymentEvents } from './events/payments.ts';
import { getActiveBotRole as getStoredActiveBotRole, setActiveBotRole } from './state.ts';
import { getPremiumPackages, savePremiumPackage, removePremiumPackage, togglePremiumPackage, sendPremiumStore, sendPremiumInvoice } from './premium.ts';
import { getHistoricalIndexerStatus, startHistoricalIndexer, pauseHistoricalIndexer, resumeHistoricalIndexer, cancelHistoricalIndexer, enqueueForwardedHistoricalSource, listHistoricalSources, listRecentHistoricalJobs } from '../services/historicalIndexing.ts';
import { registerTelegramErrorHandler } from './middleware/errorHandler.ts';
import { registerUserTrackingMiddleware } from './middleware/userTracking.ts';
import { issueAdminWebLoginToken } from '../services/adminWebAuth.ts';

let controllerBotInstance: Telegraf | null = null;
let deliveryBotInstance: Telegraf | null = null;
let isPollingActive = false;
let isDeliveryBotActive = false;
let isDeliveryBotConfigured = false;
let isWebhookActive = false;
let deliveryRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let deliveryRecoveryDelayMs = 15_000;
let deliveryStartInProgress = false;
let configuredDeliveryToken = '';
let runtimeDeliveryToken = '';
let activeTransportMode: 'webhook' | 'polling' | 'offline' = 'offline';
let webhookApp: Express | null = null;
let webhookRouteRegistered = false;
let webhookRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let pollingLaunchGeneration = 0;
let runtimeFailoverAttempted = false;
let runtimeHealthTimer: ReturnType<typeof setInterval> | null = null;
let runtimeFailoverInProgress = false;
let runtimeHealthFailures = 0;
let runtimeHealthCheckInProgress = false;
let pendingNotFoundWatcher: ReturnType<typeof setInterval> | null = null;
let pendingNotFoundCheckBusy = false;
let activeBotBroadcast: { adminId: number; cancelled: boolean } | null = null;
setActiveBotRole(config.activeBot);

const START_IMAGES_MANIFEST_URL = 'https://raw.githubusercontent.com/telebottg7-sudo/Cosplay.image/main/image/manifest.json';
const START_IMAGES_RAW_BASE = 'https://raw.githubusercontent.com/telebottg7-sudo/Cosplay.image/main/image';
type StartImageChunk = { path: string; chunk: string };
let cachedStartImageChunks: StartImageChunk[] | null = null;
const loadedStartImageChunks = new Set<string>();
const cachedStartImageLinks: string[] = [];
let lastStartImageUrl: string | null = null;

async function getRandomStartImageUrl(): Promise<string | null> {
  try {
    if (!cachedStartImageChunks) {
      const response = await fetch(START_IMAGES_MANIFEST_URL, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`Image manifest returned HTTP ${response.status}`);
      const manifest = await response.json() as {
        posts?: Array<{ path?: unknown; chunks?: unknown }>;
      };
      cachedStartImageChunks = [];
      if (Array.isArray(manifest.posts)) {
        for (const post of manifest.posts) {
          if (typeof post.path !== 'string' || !Array.isArray(post.chunks)) continue;
          for (const chunk of post.chunks) {
            if (typeof chunk === 'string' && /^[a-zA-Z0-9._-]+\.json$/.test(chunk)) {
              cachedStartImageChunks.push({ path: post.path, chunk });
            }
          }
        }
      }
      // Shuffle the archive chunk order once, so each request gradually samples different posts.
      for (let i = cachedStartImageChunks.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [cachedStartImageChunks[i], cachedStartImageChunks[j]] = [cachedStartImageChunks[j], cachedStartImageChunks[i]];
      }
    }

    // Fetch only one new archive chunk per /start instead of making dozens of requests at once.
    // Retry a few chunks if one is temporarily unavailable.
    let attempts = 0;
    while (attempts < 3 && loadedStartImageChunks.size < cachedStartImageChunks.length) {
      const nextChunk = cachedStartImageChunks.find((item) => !loadedStartImageChunks.has(`${item.path}/${item.chunk}`));
      if (!nextChunk) break;
      const key = `${nextChunk.path}/${nextChunk.chunk}`;
      loadedStartImageChunks.add(key);
      attempts++;
      try {
        const chunkUrl = `${START_IMAGES_RAW_BASE}/${encodeURIComponent(nextChunk.path)}/${encodeURIComponent(nextChunk.chunk)}`;
        const chunkResponse = await fetch(chunkUrl, { signal: AbortSignal.timeout(5000) });
        if (!chunkResponse.ok) continue;
        const chunkData: unknown = await chunkResponse.json();
        if (Array.isArray(chunkData)) {
          for (const value of chunkData) {
            if (typeof value === 'string' && /^https?:\/\//i.test(value) && !cachedStartImageLinks.includes(value)) {
              cachedStartImageLinks.push(value);
            }
          }
        }
      } catch {
        // Skip unavailable chunks; the next start can still use cached images.
      }
    }

    if (!cachedStartImageLinks.length) return null;
    const candidates = cachedStartImageLinks.filter((url) => url !== lastStartImageUrl);
    const pool = candidates.length ? candidates : cachedStartImageLinks;
    const selected = pool[Math.floor(Math.random() * pool.length)];
    lastStartImageUrl = selected;
    return selected;
  } catch (err) {
    console.warn('[StartImage] Could not load image archive:', err instanceof Error ? err.message : String(err));
    return null;
  }
}
function tokenForRole(role: 'primary' | 'backup'): string {
  return role === 'backup' ? config.backupBotToken : config.botToken;
}

function availableRole(preferred: 'primary' | 'backup'): 'primary' | 'backup' | null {
  if (tokenForRole(preferred)) return preferred;
  const fallback = preferred === 'primary' ? 'backup' : 'primary';
  return tokenForRole(fallback) ? fallback : null;
}

let deliveryRestartPromise: Promise<boolean> | null = null;

async function restartDeliveryRuntime(): Promise<boolean> {
  if (deliveryRestartPromise) return deliveryRestartPromise;
  deliveryRestartPromise = (async () => {
    // The Delivery Bot Manager is the source of truth. The legacy setting is
    // synchronised for startup compatibility, but must not override the selected bot.
    try {
      const selectedBot = await getActiveDeliveryBot();
      configuredDeliveryToken = selectedBot?.token || '';
      if (configuredDeliveryToken) {
        await setSetting('delivery_bot_token', configuredDeliveryToken);
      }
    } catch (error) {
      console.error('[DeliveryBot] Could not reload selected bot configuration:', error);
      return false;
    }
    if (deliveryRecoveryTimer) { clearTimeout(deliveryRecoveryTimer); deliveryRecoveryTimer = null; }
    isDeliveryBotConfigured = Boolean(configuredDeliveryToken);

    const previousBot = deliveryBotInstance;
    const previousToken = runtimeDeliveryToken;
    if (previousBot) {
      try { previousBot.stop('Manual delivery bot restart'); } catch {}
    }
    isDeliveryBotActive = false;

    if (!configuredDeliveryToken) {
      deliveryBotInstance = null;
      runtimeDeliveryToken = '';
      cachedBotUsername = null;
      return true;
    }

    // When the token changes, carry over the already-registered delivery middleware
    // to a fresh Telegraf instance. The controller bot is never stopped or relaunched.
    if (previousBot && previousToken !== configuredDeliveryToken) {
      const replacement = new Telegraf(configuredDeliveryToken);
      replacement.use(previousBot.middleware());
      deliveryBotInstance = replacement;
      runtimeDeliveryToken = configuredDeliveryToken;
      cachedBotUsername = null;
    } else if (!previousBot) {
      // The service may have booted before a delivery bot was configured. In that
      // case there is no registered delivery middleware to transfer. Rebuild the
      // runtime once so setupBots() registers every delivery handler on a fresh bot.
      // This rare bootstrap path restarts the controller too; normal restarts remain
      // isolated to the delivery bot.
      console.warn('[DeliveryBot] No existing delivery instance; rebuilding bot runtime to register delivery handlers.');
      return startBotPolling();
    }

    const target = deliveryBotInstance;
    if (!target) return false;

    if (activeTransportMode === 'webhook' && webhookApp && config.webhookUrl && config.webhookSecret) {
      try {
        await target.telegram.getMe();
        await target.telegram.setWebhook(`${config.webhookUrl}${config.webhookPath}`, {
          secret_token: config.webhookSecret,
          drop_pending_updates: false,
        });
        isDeliveryBotActive = true;
        return true;
      } catch (error) {
        console.error('[DeliveryBot] Webhook restart failed:', error);
        isDeliveryBotActive = false;
        return false;
      }
    }
    return startDeliveryBotWithRecovery();
  })().finally(() => { deliveryRestartPromise = null; });
  return deliveryRestartPromise;
}

/**
 * Telegram requires callback queries to be acknowledged quickly. Some admin actions
 * perform database or Telegram API work and can take longer than Telegram's callback
 * window. Acknowledge once up front, then let the action continue independently of
 * Telegraf's update-handler timeout. Existing handlers may still call answerCbQuery;
 * make those calls idempotent so they cannot trigger "query is too old".
 */
function registerFastCallbackMiddleware(bot: Telegraf, botLabel: string): void {
  bot.use(async (ctx, next) => {
    if (!ctx.callbackQuery) return next();

    const originalAnswer = ctx.answerCbQuery.bind(ctx);
    let acknowledgement: Promise<unknown> | null = null;
    ctx.answerCbQuery = ((...args: any[]) => {
      if (acknowledgement) return acknowledgement;
      acknowledgement = originalAnswer(...args).catch(() => undefined);
      return acknowledgement;
    }) as typeof ctx.answerCbQuery;

    // Stop Telegram's spinner before any handler performs I/O.
    await ctx.answerCbQuery().catch(() => undefined);

    // Do not keep the polling/webhook update open while a callback action works.
    // The action retains its normal error logging, but a late failure cannot hold
    // up acknowledgement or cause Telegram to retry this update.
    void next().catch((error: unknown) => {
      console.error(`[${botLabel}] Callback handler failed for update #${ctx.update.update_id}:`, error);
    });
  });
}

function setupBots(controllerBot: Telegraf, deliveryBot: Telegraf | null): void {

  if (deliveryBot) {
    registerPaymentEvents(deliveryBot);
    installMessageDeleteTimer(deliveryBot);
    registerTelegramErrorHandler(deliveryBot);
    registerFastCallbackMiddleware(deliveryBot, 'DeliveryBot');
    registerUserTrackingMiddleware(deliveryBot);
  }

  installMessageDeleteTimer(controllerBot);
  registerTelegramErrorHandler(controllerBot);
  registerFastCallbackMiddleware(controllerBot, 'AdminBot');
  registerUserTrackingMiddleware(controllerBot);

  // The controller is the private Admin Bot; its command set is intentionally separate
  // from the public Delivery Bot command set below.
  controllerBot.command('start', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply('This is the PiratecultJAV administration bot. Access is restricted.');
    }
    return ctx.reply(
      '🛠 <b>PiratecultJAV Admin Bot</b>\n\n' +
      'Use /webadmin to generate a one-time website dashboard login token.\n' +
      'Use /admin or /settings to open Telegram administration.',
      { parse_mode: 'HTML' },
    );
  });

  controllerBot.command('webadmin', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    if (ctx.chat.type !== 'private') {
      return ctx.reply('For security, generate website login tokens only in a private chat with the Admin Bot.');
    }

    try {
      const issued = await issueAdminWebLoginToken(ctx.from!.id);
      const baseUrl = (
        process.env.PUBLIC_APP_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        (process.env.RENDER_EXTERNAL_HOSTNAME ? 'https://' + process.env.RENDER_EXTERNAL_HOSTNAME : 'https://piratecultjav.onrender.com')
      ).replace(/\/$/, '');
      const loginUrl = baseUrl + '/admin';
      return ctx.reply(
        '🔐 <b>Website Admin Login</b>\n\n' +
        '1. Open: <a href="' + escapeHtml(loginUrl) + '">Admin Dashboard</a>\n' +
        '2. Copy and paste this one-time token into the login page.\n\n' +
        '<code>' + escapeHtml(issued.token) + '</code>\n\n' +
        '⏳ Expires in 5 minutes. The token can be used once only.\n' +
        'After login, your browser session remains active for up to 12 hours.',
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
    } catch (err) {
      console.error('[AdminAuth] Could not issue website login token:', err);
      return ctx.reply('❌ Could not generate a login token. Please try again shortly.');
    }
  });

  void controllerBot.telegram.setMyCommands([
    { command: 'start', description: 'Open Admin Bot help' },
    { command: 'webadmin', description: 'Generate website dashboard login token' },
    { command: 'admin', description: 'Open Telegram admin controls' },
    { command: 'settings', description: 'Open administration settings' },
    { command: 'stats', description: 'View users, catalog and job statistics' },
    { command: 'analytics', description: 'View delivery analytics' },
    { command: 'jobs', description: 'View recent indexing jobs' },
    { command: 'history', description: 'Manage historical indexing' },
  ]).catch(err => console.warn('[AdminBot] Could not publish command menu:', err));

  if (deliveryBot) {
    void deliveryBot.telegram.setMyCommands([
      { command: 'start', description: 'Start the bot or get a video' },
      { command: 'help', description: 'Show help and commands' },
      { command: 'premium', description: 'View premium plans' },
      { command: 'promo', description: 'Redeem a promo code' },
      { command: 'referral', description: 'View your referral link' },
      { command: 'dashboard', description: 'View your account dashboard' },
      { command: 'plan', description: 'View your current plan' },
      { command: 'leaderboard', description: 'View referral leaderboard' },
    ]).catch(err => console.warn('[DeliveryBot] Could not publish command menu:', err));
  }

  // Let an admin opt a requester into a one-time alert when a matching catalog item appears.
  controllerBot.action(/^notfound:watch:([a-f0-9]+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    const requestId = ctx.match[1];
    const alerts = await getSetting<any[]>('not_found_alerts', []);
    const request = Array.isArray(alerts) ? alerts.find((item) => item?.id === requestId) : null;
    if (!request) return ctx.answerCbQuery('This request has expired.', { show_alert: true });
    const pending = await getSetting<any[]>('pending_not_found_notifications', []);
    const requests = Array.isArray(pending) ? pending : [];
    if (!requests.some((item) => item?.id === requestId)) {
      requests.push(request);
      await setSetting('pending_not_found_notifications', requests.slice(-500));
    }
    await ctx.answerCbQuery('We will notify the user when a match is added.');
    return ctx.editMessageReplyMarkup({
      inline_keyboard: [[Markup.button.callback('🔔 User will be notified when added', 'notfound:watching')]],
    }).catch(() => undefined);
  });

  controllerBot.action('notfound:watching', async (ctx) => ctx.answerCbQuery('This request is already being watched.'));

  // Poll pending requests in the settings store and notify users once a matching catalog result exists.
  if (pendingNotFoundWatcher) clearInterval(pendingNotFoundWatcher);
  pendingNotFoundWatcher = setInterval(async () => {
    if (pendingNotFoundCheckBusy) return;
    pendingNotFoundCheckBusy = true;
    try {
        const pending = await getSetting<any[]>('pending_not_found_notifications', []);
        if (!Array.isArray(pending) || pending.length === 0) return;
        const remaining: any[] = [];
        for (const request of pending) {
          if (!request || !Number.isSafeInteger(Number(request.userId)) || !request.query) continue;
          try {
            const result = await searchVideos(String(request.query), 10, 0);
            if (!result.videos.length) {
              remaining.push(request);
              continue;
            }
            const query = String(request.query).trim().toLowerCase();
            const match = result.videos.find((video: any) =>
              String(video.code || '').toLowerCase() === query ||
              String(video.title || '').toLowerCase().includes(query) ||
              query.includes(String(video.code || '').toLowerCase())
            );
            if (!match) {
              remaining.push(request);
              continue;
            }
            const targetBot = deliveryBot || controllerBot;
            const me = await targetBot.telegram.getMe();
            const safe = (value: unknown) => escapeHtml(value ?? '—');
            await (deliveryBot || controllerBot).telegram.sendMessage(
              Number(request.userId),
              '🎉 <b>Your requested video has been added!</b>\n\n🎬 <b>' + safe(match.code) + '</b> — ' + safe(match.title) +
              '\n\nTap below to get it.',
              {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.url('🎬 Get Video', 'https://t.me/' + me.username + '?start=' + encodeURIComponent(String(match.code)))]])
              },
            );
          } catch (err) {
            // Keep it pending on temporary database or Telegram errors.
            remaining.push(request);
            console.warn('[NotFoundWatch] Check failed:', err instanceof Error ? err.message : String(err));
          }
        }
        await setSetting('pending_not_found_notifications', remaining.slice(-500));
    } catch (err) {
      console.warn('[NotFoundWatch] Poll failed:', err instanceof Error ? err.message : String(err));
    } finally {
      pendingNotFoundCheckBusy = false;
    }
  }, 120_000);
  pendingNotFoundWatcher.unref?.();


  controllerBot.command('adddeliverybot', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const raw = ctx.message.text.replace(/^\/adddeliverybot\s*/i, '').trim();
    const separator = raw.indexOf('|');
    if (separator < 1) return ctx.reply('Usage: <code>/adddeliverybot Bot Name | BOT_TOKEN</code>', { parse_mode: 'HTML' });
    const name = raw.slice(0, separator).trim().slice(0, 32);
    const token = raw.slice(separator + 1).trim();
    await ctx.deleteMessage().catch(() => undefined);
    if (!name || !token) return ctx.reply('❌ Provide both a bot name and token.');
    try {
      const candidate = new Telegraf(token);
      const info = await candidate.telegram.getMe();
      const controllerIds = new Set<number>();
      if (config.botToken) controllerIds.add((await new Telegraf(config.botToken).telegram.getMe()).id);
      if (config.backupBotToken) controllerIds.add((await new Telegraf(config.backupBotToken).telegram.getMe()).id);
      if (controllerIds.has(info.id)) return ctx.reply('❌ A controller bot cannot be registered as a delivery bot.');
      await addDeliveryBot({ id: String(info.id), name, username: info.username || '', token });
      const bots = await getDeliveryBots();
      const activeId = await getActiveDeliveryBotId();
      const selected = activeId === String(info.id);
      await ctx.reply(
        '✅ <b>Delivery bot added</b>\n\n🤖 <b>' + escapeHtml(name) + '</b> · @' + escapeHtml(info.username || 'unknown') +
        '\n🧩 Configured bots: <b>' + bots.length + '</b>' +
        (selected ? '\n\nFirst bot selected. Restarting runtime…' : '\n\nSelect it from Delivery Bot Manager when needed.'),
        { parse_mode: 'HTML' },
      );
      if (selected) setTimeout(() => { void restartDeliveryRuntime(); }, 500);
    } catch (err) {
      console.warn('[DeliveryBot] Could not add bot:', err instanceof Error ? err.message : String(err));
      return ctx.reply('❌ Could not add this bot. Token validation failed or it is already registered.');
    }
  });

  controllerBot.command('setdeliverybot', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const token = ctx.message.text.split(/\s+/)[1];
    if (!token) return ctx.reply('Usage: /setdeliverybot <token>');
    await ctx.deleteMessage().catch(() => undefined);
    try {
      const candidate = new Telegraf(token);
      const info = await candidate.telegram.getMe();
      const controllerIds = new Set<number>();
      if (config.botToken) controllerIds.add((await new Telegraf(config.botToken).telegram.getMe()).id);
      if (config.backupBotToken) controllerIds.add((await new Telegraf(config.backupBotToken).telegram.getMe()).id);
      if (controllerIds.has(info.id)) return ctx.reply('❌ A controller bot cannot be used as a delivery bot.');
      await replaceActiveDeliveryBot({
        id: String(info.id),
        name: info.first_name || info.username || 'Delivery Bot',
        username: info.username || '',
        token,
      });
      await ctx.reply('✅ Active delivery bot replaced and validated. Restarting runtime…');
      setTimeout(() => { void restartDeliveryRuntime(); }, 500);
    } catch (err) {
      console.warn('[DeliveryBot] Rejected replacement token:', err instanceof Error ? err.message : String(err));
      return ctx.reply('❌ Telegram rejected that token or it is already registered. Existing configuration was not changed.');
    }
  });

  // 2. Start command
  deliveryBot?.command('dashboard', async (ctx) => sendUserPlan(ctx));
  deliveryBot?.command('leaderboard', async (ctx) => sendReferralLeaderboard(ctx));
  deliveryBot?.command('plan', async (ctx) => sendUserPlan(ctx));

deliveryBot?.command('start', async (ctx) => {
    const startText = 'text' in ctx.message ? ctx.message.text : '';
    let payload = startText.replace(/^\/start(?:@\w+)?\s*/i, '').trim();

    if (payload && /^ref_\d+$/i.test(payload) && ctx.from) {
      const referrerId = Number(payload.slice(4));
      try {
        const referral = await registerReferral(referrerId, ctx.from.id);
        if (referral.success) {
          await ctx.reply('✅ Referral tracked! The inviter will receive +1 day of unlimited access after you successfully receive your first video.');
        }
      } catch (err) {
        console.warn('[Referral] Failed:', err instanceof Error ? err.message : String(err));
      }
      // Referral payload is not a video code.
      if (payload.toLowerCase().startsWith('ref_')) {
        payload = '';
      }
    }

    if (payload) {
      const videoId = extractVideoIdFromStartPayload(payload);
      return deliverVideoToUser(deliveryBot!, ctx, videoId ?? payload, videoId ? 'deep_link' : 'unknown');
    }

    // Enforce required-channel membership on a plain /start as well as on video delivery.
    // Deep-link starts are checked again inside deliverVideoToUser before quota or delivery.
    if (ctx.from) {
      try {
        const forceSub = await checkUserForceSub(deliveryBot!, ctx.from.id);
        if (!forceSub.passed) {
          const rows: any[] = forceSub.missingChannels.map(ch => [
            Markup.button.url(
              ch.request_mode ? '📨 Request to Join ' + ch.title : 'Join ' + ch.title,
              ch.invite_link || 'https://t.me/' + ch.channel_id.replace('@', ''),
            ),
          ]);
          rows.push([Markup.button.callback('✅ Check Membership', 'check_sub')]);
          return ctx.reply(
            '🔒 <b>Join the required channel(s) first</b>\n\nSubscribe to every required channel, then tap Check Membership.',
            { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) },
          );
        }
      } catch (err) {
        console.error('[ForceSub] /start membership check failed:', err);
        return ctx.reply('⚠️ Membership verification is temporarily unavailable. Please try /start again shortly.');
      }
    }

    const welcome = [
      '✦ <b>PIRATECULTJAV</b> ✦',
      '',
      '👋 Welcome! Search videos by code or keyword.',
      '📥 Open a video from the website using <b>Get Video</b>.',
      '',
      '💡 Try: <code>ADN-001</code> · <code>STAR-765</code>',
      '',
      '<i>Choose an option below.</i>',
    ].join('\n');

    const startKeyboard = Markup.inlineKeyboard([
      [Markup.button.callback('🔎 Search Catalog', 'menu:search')],
      [
        Markup.button.callback('📊 Account', 'user:plan'),
        Markup.button.callback('💎 Premium', 'premium:store'),
        Markup.button.callback('🎟️ Promo', 'user:promo'),
      ],
      [
        Markup.button.callback('🔗 Refer', 'user:referral'),
        Markup.button.callback('🏆 Leaderboard', 'user:leaderboard'),
      ],
      [Markup.button.callback('❓ Help & Support', 'menu:help')],
      [Markup.button.url('🌐 Open Website', 'https://piratecultjav.onrender.com/')],
    ]);

    // Send a shuffled archive image with the welcome caption. Fall back to text if unavailable.
    const startImageUrl = await getRandomStartImageUrl();
    if (startImageUrl) {
      try {
        return await ctx.replyWithPhoto(startImageUrl, {
          caption: welcome,
          parse_mode: 'HTML',
          ...startKeyboard,
        });
      } catch (err) {
        console.warn('[StartImage] Telegram could not send selected image:', err instanceof Error ? err.message : String(err));
      }
    }
    return ctx.reply(welcome, { parse_mode: 'HTML', ...startKeyboard });
  });

  // Help and search shortcuts use the same navigation style as the home screen.
  deliveryBot?.command('help', async (ctx) => {
    const helpText = [
      '❓ <b>PIRATECULTJAV HELP</b>',
      '',
      '🔎 <b>Search:</b> send a video code or keyword, or tap Search Catalog.',
      '🎬 <b>Website delivery:</b> tap Get Video on the website to open the matching video here.',
      '📊 <b>Account:</b> check your plan, daily allowance, and referrals.',
      '',
      '<b>Examples</b>',
      '<code>ADN-001</code>',
      '<code>STAR-765</code>',
      '',
      'Use the buttons below to navigate.'
    ].join('\n');
    return ctx.reply(helpText, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔎 Search Catalog', 'menu:search')],
        [Markup.button.callback('📊 My Account', 'user:plan'), Markup.button.callback('🏠 Home', 'menu:home')],
      ]),
    });
  });

  deliveryBot?.command('search', async (ctx) => {
    return ctx.reply(
      '🔎 <b>Search the catalog</b>\n\nSend a video code (for example <code>ADN-001</code>) or a keyword in your next message.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'menu:home')]]) },
    );
  });

  deliveryBot?.action('menu:home', async (ctx) => {
    await ctx.answerCbQuery();
    const welcome = [
      '╭━━━━━━━━━━━━━━━━━━━━╮',
      '      ✦ <b>PIRATECULTJAV</b> ✦',
      '╰━━━━━━━━━━━━━━━━━━━━╯',
      '',
      '👋 Welcome to your video library assistant.',
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      '⚡ <b>WHAT WOULD YOU LIKE TO DO?</b>',
      '',
      '🔎 Search the catalog by code or keyword.',
      '🎬 Open a video using the website’s Get Video button.',
      '📊 Check your plan and daily allowance.',
      '',
      '💡 <b>Try a code</b>',
      '<code>ADN-001</code>  ·  <code>STAR-765</code>',
      '',
      '<i>Choose an option below to get started.</i>'
    ].join('\n');
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('🔎 Search Catalog', 'menu:search')],
      [
        Markup.button.callback('📊 Account', 'user:plan'),
        Markup.button.callback('💎 Premium', 'premium:store'),
        Markup.button.callback('🎟️ Promo', 'user:promo'),
      ],
      [
        Markup.button.callback('🔗 Refer', 'user:referral'),
        Markup.button.callback('🏆 Leaderboard', 'user:leaderboard'),
      ],
      [Markup.button.callback('❓ Help & Support', 'menu:help')],
      [Markup.button.url('🌐 Open Website', 'https://piratecultjav.onrender.com/')],
    ]);
    return ctx.editMessageText(welcome, { parse_mode: 'HTML', ...keyboard }).catch(() =>
      ctx.reply(welcome, { parse_mode: 'HTML', ...keyboard })
    );
  });

  deliveryBot?.action('menu:search', async (ctx) => {
    await ctx.answerCbQuery();
    const prompt = '🔎 <b>Search the catalog</b>\n\nSend a video code or keyword in your next message.\n\nExamples: <code>ADN-001</code>, <code>STAR-765</code>';
    const options = { parse_mode: 'HTML' as const, ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'menu:home')]]) };
    try {
      return await ctx.editMessageText(prompt, options);
    } catch (err) {
      if (err instanceof Error && /message is not modified/i.test(err.message)) return;
      return ctx.reply(prompt, options);
    }
  });

  deliveryBot?.action('menu:help', async (ctx) => {
    await ctx.answerCbQuery();
    const helpText = [
      '❓ <b>PIRATECULTJAV HELP</b>',
      '',
      '🔎 <b>Search:</b> send a video code or keyword, or tap Search Catalog.',
      '🎬 <b>Website delivery:</b> tap Get Video on the website to open the matching video here.',
      '📊 <b>Account:</b> check your plan, daily allowance, and referrals.',
      '',
      '<b>Examples</b>',
      '<code>ADN-001</code>',
      '<code>STAR-765</code>',
      '',
      'Use the buttons below to navigate.'
    ].join('\n');
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('🔎 Search Catalog', 'menu:search')],
      [Markup.button.callback('📊 My Account', 'user:plan'), Markup.button.callback('🏠 Home', 'menu:home')],
    ]);
    try {
      return await ctx.editMessageText(helpText, { parse_mode: 'HTML', ...keyboard });
    } catch (err) {
      if (err instanceof Error && /message is not modified/i.test(err.message)) return;
      return ctx.reply(helpText, { parse_mode: 'HTML', ...keyboard });
    }
  });

  // 3. Cancel command
  controllerBot.command('cancel', async (ctx) => {
    if (ctx.from) {
      await clearAdminSession(ctx.from.id);
    }
    return ctx.reply('Current operation canceled.');
  });

  // Advanced delivery analytics for administrators.
  controllerBot.command('analytics', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    const rawHours = Number(ctx.message.text.trim().split(/\s+/)[1] || '24');
    const hours = Number.isFinite(rawHours) ? Math.min(Math.max(Math.floor(rawHours), 1), 168) : 24;
    try {
      const stats = await getVideoDeliveryAnalytics(hours);
      const top = stats.topVideos.length ? stats.topVideos.map((item, index) => (index + 1) + '. <code>' + escapeHtml(item.code) + '</code> — ' + item.deliveries).join('\n') : 'No successful deliveries yet.';
      return ctx.reply('📊 <b>Delivery Analytics</b>\n\n⏱ Window: <b>' + hours + 'h</b>\n👥 Unique users: <b>' + stats.uniqueUsers + '</b>\n🎬 Attempts: <b>' + stats.attempts + '</b>\n✅ Delivered: <b>' + stats.delivered + '</b>\n🔒 Force-sub blocks: <b>' + stats.forceSubBlocks + '</b>\n🚫 Limit blocks: <b>' + stats.limitBlocks + '</b>\n⚠️ Delivery failures: <b>' + stats.failures + '</b>\n\n🔥 <b>Top delivered videos</b>\n' + top, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Refresh', 'analytics:24')], [Markup.button.callback('⬅️ Admin Center', 'settings:main')]]) });
    } catch (err) {
      console.error('[Analytics] Failed:', err);
      return ctx.reply('⚠️ Could not load delivery analytics.');
    }
  });
  // 4. Admin stats command
  controllerBot.command('stats', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply('Unauthorized: Admin access required.');
    }

    const [userCount, videoCount, jobsCount] = await Promise.all([
      countUsers(),
      countVideos(),
      countJobs(),
    ]);

    const msg = [
      `📊 *PiratecultJAV Statistics*`,
      `\n👥 *Users:* \`${userCount}\``,
      `🎬 *Cataloged Videos:* \`${videoCount}\``,
      `\n⚙️ *Index Jobs Queue:*`,
      `• Queued: \`${jobsCount.queued}\``,
      `• Processing: \`${jobsCount.processing}\``,
      `• Completed: \`${jobsCount.completed}\``,
      `• Failed: \`${jobsCount.failed}\``,
      `• Total: \`${jobsCount.total}\``,
    ].join('\n');

    return ctx.replyWithMarkdown(msg);
  });

  async function showMissedCodes(ctx: any, requestedPage = 1, edit = false) {
    try {
      const pageSize = 20;
      const first = await listMissedCodes(pageSize, (requestedPage - 1) * pageSize);
      const pageCount = Math.max(1, Math.ceil(first.total / pageSize));
      const page = Math.min(Math.max(1, requestedPage), pageCount);
      const result = page === requestedPage ? first : await listMissedCodes(pageSize, (page - 1) * pageSize);
      const lines = [
        '🧾 <b>Codes Missing Metadata</b>',
        `📊 Total: <b>${result.total}</b> · Page <b>${page}/${pageCount}</b>`,
        '',
        ...(result.codes.length ? result.codes.map((item, index) =>
          `${(page - 1) * pageSize + index + 1}. <code>${escapeHtml(item.code)}</code> — ${escapeHtml(item.failure_reason || 'No metadata')}`
        ) : ['No missed codes recorded yet.']),
        '',
        'Use Add to submit the title and video, or Thumbnail to update the image on the existing catalog record.'
      ];
      const rows: any[] = result.codes.flatMap(item => [
        [
          Markup.button.callback('➕ Add ' + item.code.slice(0, 24), 'missedcodes:add:' + item.code.slice(0, 40)),
          Markup.button.callback('🖼️ Thumbnail', 'missedcodes:thumb:' + item.code.slice(0, 40)),
        ],
      ]);
      const nav: any[] = [];
      if (page > 1) nav.push(Markup.button.callback('⬅️ Previous', 'missedcodes:page:' + (page - 1)));
      if (page < pageCount) nav.push(Markup.button.callback('Next ➡️', 'missedcodes:page:' + (page + 1)));
      if (nav.length) rows.push(nav);
      rows.push([Markup.button.callback('🔄 Refresh', 'missedcodes:page:' + page)]);
      rows.push([Markup.button.callback('🖼️ Missing Thumbnail Channel', 'missingchannel:manage')]);
      const text = lines.join('\n');
      if (edit && ctx.callbackQuery) {
        try { return await ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }); }
        catch (err) {
          if (err instanceof Error && /message is not modified/i.test(err.message)) return;
        }
      }
      return ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
    } catch (err) {
      console.error('[MissedCodes] Failed to list:', err);
      return ctx.reply('❌ Could not load missed codes. Make sure Supabase migration 004_missed_metadata_codes.sql has been applied.');
    }
  }


  async function renderMissingCodeChannel(ctx: any, edit = true) {
    const channelId = await getSetting<string>('missing_code_channel', '');
    const text =
      '🖼️ <b>MISSING THUMBNAIL CHANNEL</b>\n━━━━━━━━━━━━━━━━━━━━\n\n' +
      'Status: <b>' + (channelId ? '🟢 Configured' : '⚪ Not configured') + '</b>\n' +
      'Channel: <code>' + escapeHtml(channelId || '—') + '</code>\n\n' +
      'Post exactly one photo per message. The caption must contain only one exact video code, for example <code>IPZZ-979</code>.\n' +
      'The indexer copies the photo into the dump channel, links it to the existing video record, and clears the matching missing-code entry.\n\n' +
      'The controller bot must be an administrator in this channel.';
    const rows: any[] = [
      [Markup.button.callback(channelId ? '🔁 Replace Channel' : '➕ Set Channel', 'missingchannel:set')],
    ];
    if (channelId) {
      rows.push([Markup.button.callback('🧪 Test Channel Access', 'missingchannel:test')]);
      rows.push([Markup.button.callback('🔕 Disable Channel', 'missingchannel:disable:confirm')]);
    }
    rows.push([Markup.button.callback('🔄 Refresh', 'missingchannel:refresh')]);
    rows.push([Markup.button.callback('⬅️ Missing Codes', 'admin:missedcodes')]);
    const options = { parse_mode: 'HTML' as const, ...Markup.inlineKeyboard(rows) };
    if (edit && ctx.callbackQuery) {
      return ctx.editMessageText(text, options).catch(() => ctx.reply(text, options));
    }
    return ctx.reply(text, options);
  }

  async function saveMissingCodeChannel(ctx: any, channelId: string) {
    const me = await ctx.telegram.getMe();
    const chat = await ctx.telegram.getChat(channelId);
    if (chat.type !== 'channel') {
      throw new Error('That chat is not a Telegram channel.');
    }
    if (String(chat.id) === String(config.dumpChatId) ||
        (config.screenshotChatId && String(chat.id) === String(config.screenshotChatId))) {
      throw new Error('Use a separate channel, not the dump channel or screenshot channel.');
    }
    const member = await ctx.telegram.getChatMember(channelId, me.id);
    if (!['administrator', 'creator'].includes(member.status)) {
      throw new Error('The controller bot must be an administrator in the channel to receive channel posts.');
    }
    await setSetting('missing_code_channel', String(chat.id));
    await clearAdminSession(ctx.from.id);
    return ctx.reply(
      '✅ <b>Missing Code Channel saved</b>\n\n📡 Channel: <b>' + escapeHtml(chat.title) + '</b>\n🆔 <code>' + escapeHtml(chat.id) + '</code>\n\nNow post one photo per message with only its exact code as the caption.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🧪 Test Channel Access', 'missingchannel:test')],
        [Markup.button.callback('⬅️ Missing Channel Settings', 'missingchannel:manage')],
      ]) },
    );
  }

  controllerBot.action('missingchannel:manage', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    return renderMissingCodeChannel(ctx, true);
  });

  controllerBot.action('missingchannel:refresh', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery('Refreshing…');
    return renderMissingCodeChannel(ctx, true);
  });

  controllerBot.action('missingchannel:set', async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await setAdminSession(ctx.from.id, 'missing_code_channel', 'awaiting_channel');
    await ctx.answerCbQuery();
    return ctx.reply(
      '➕ <b>Set Missing Code Channel</b>\n\nSend the numeric channel ID (for example <code>-1001234567890</code>), or forward a post from that channel.\n\nAdd the controller bot as an administrator first. Send /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'missingchannel:cancel')]]) },
    );
  });

  controllerBot.action('missingchannel:cancel', async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await clearAdminSession(ctx.from.id);
    await ctx.answerCbQuery('Cancelled.');
    return renderMissingCodeChannel(ctx, false);
  });

  controllerBot.action('missingchannel:disable:confirm', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '⚠️ <b>Disable Missing Code Channel?</b>\n\nNew photos in the configured channel will no longer be processed automatically. Existing catalog records and thumbnails will remain unchanged.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🔕 Yes, disable', 'missingchannel:disable')],
        [Markup.button.callback('↩️ Cancel', 'missingchannel:manage')],
      ]) },
    );
  });

  controllerBot.action('missingchannel:disable', async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await setSetting('missing_code_channel', '');
    await clearAdminSession(ctx.from.id);
    await ctx.answerCbQuery('Missing Code Channel disabled.');
    return renderMissingCodeChannel(ctx, true);
  });

  controllerBot.action('missingchannel:test', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    const channelId = await getSetting<string>('missing_code_channel', '');
    if (!channelId) return ctx.answerCbQuery('Configure a channel first.', { show_alert: true });
    await ctx.answerCbQuery('Testing access…');
    try {
      const me = await ctx.telegram.getMe();
      const chat = await ctx.telegram.getChat(channelId);
      const member = await ctx.telegram.getChatMember(channelId, me.id);
      const isAdminInChannel = ['administrator', 'creator'].includes(member.status);
      const title = 'title' in chat ? chat.title : channelId;
      return ctx.editMessageText(
        '🧪 <b>Missing Code Channel Test</b>\n\n📡 <b>' + escapeHtml(title) + '</b>\n🆔 <code>' + escapeHtml(channelId) + '</code>\n\n' +
        (isAdminInChannel ? '✅' : '❌') + ' Bot administrator access: <b>' + (isAdminInChannel ? 'OK' : 'NOT ADMIN') + '</b>\n\n' +
        (isAdminInChannel ? 'New photo posts can be received by the indexer.' : 'Promote the controller bot to channel administrator, then test again.'),
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Test Again', 'missingchannel:test')],
          [Markup.button.callback('⬅️ Missing Channel Settings', 'missingchannel:manage')],
        ]) },
      );
    } catch (err) {
      return ctx.editMessageText(
        '❌ <b>Channel test failed</b>\n\n' + escapeHtml(err instanceof Error ? err.message : String(err)),
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'missingchannel:manage')]]) },
      );
    }
  });


  // 5. Admin /post workflow
  controllerBot.command('post', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply('Unauthorized: Admin access required.');
    }

    await setAdminSession(ctx.from.id, 'post', 'awaiting_code');
    return ctx.reply('📝 *Admin Post:* Please enter the JAV code to post (e.g. `ADN-001`):', {
      parse_mode: 'Markdown',
    });
  });

  async function showMissingThumbnails(ctx: any, requestedPage = 1, edit = false) {
    try {
      const pageSize = 20;
      const first = await listVideosWithoutThumbnail(pageSize, (requestedPage - 1) * pageSize);
      const pageCount = Math.max(1, Math.ceil(first.total / pageSize));
      const page = Math.min(Math.max(1, requestedPage), pageCount);
      const result = page === requestedPage ? first : await listVideosWithoutThumbnail(pageSize, (page - 1) * pageSize);
      const lines = [
        '🖼️ <b>Videos With No Screenshot</b>',
        '📊 Missing: <b>' + result.total + '</b> · Page <b>' + page + '/' + pageCount + '</b>',
        '',
        ...(result.videos.length
          ? result.videos.map((video, index) =>
              ((page - 1) * pageSize + index + 1) + '. <code>' + escapeHtml(video.code) + '</code> — ' + escapeHtml(video.title || 'Untitled')
            )
          : ['✅ Every catalog video has a screenshot.']),
      ];
      const rows: any[] = [];
      const nav: any[] = [];
      if (page > 1) nav.push(Markup.button.callback('⬅️ Previous', 'missingthumbs:page:' + (page - 1)));
      if (page < pageCount) nav.push(Markup.button.callback('Next ➡️', 'missingthumbs:page:' + (page + 1)));
      if (nav.length) rows.push(nav);
      rows.push([
        Markup.button.callback('🔄 Refresh', 'missingthumbs:page:' + page),
        Markup.button.callback('📄 Export TXT', 'missingthumbs:export'),
      ]);
      rows.push([Markup.button.callback('⬅️ Admin Center', 'settings:main')]);
      const options = { parse_mode: 'HTML' as const, ...Markup.inlineKeyboard(rows) };
      const message = lines.join('\n');
      if (edit && ctx.callbackQuery) {
        try { return await ctx.editMessageText(message, options); }
        catch (err) {
          if (err instanceof Error && /message is not modified/i.test(err.message)) return;
          return ctx.reply(message, options);
        }
      }
      return ctx.reply(message, options);
    } catch (err) {
      console.error('[MissingThumbnails] Failed to list:', err);
      return ctx.reply('❌ Could not load videos without screenshots.');
    }
  }

  controllerBot.action('admin:missingthumbnails', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery('Loading missing screenshots…');
    return showMissingThumbnails(ctx, 1, true);
  });

  controllerBot.command('missingthumbnails', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    const requestedPage = Number(ctx.message.text.trim().split(/\s+/)[1] || '1');
    return showMissingThumbnails(ctx, Number.isInteger(requestedPage) ? Math.max(1, requestedPage) : 1);
  });

  controllerBot.action(/^missingthumbs:page:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    return showMissingThumbnails(ctx, Math.max(1, Number(ctx.match[1]) || 1), true);
  });

  controllerBot.action('missingthumbs:export', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery('Preparing export…');
    try {
      const all: Array<{ code: string; title: string }> = [];
      let offset = 0;
      let total = 0;
      do {
        const batch = await listVideosWithoutThumbnail(500, offset);
        total = batch.total;
        all.push(...batch.videos.map((video) => ({ code: video.code, title: video.title || 'Untitled' })));
        offset += batch.videos.length;
        if (!batch.videos.length) break;
      } while (offset < total);
      if (!all.length) return ctx.reply('✅ No videos are missing screenshots.');
      const content = [
        'VIDEOS WITH NO SCREENSHOT',
        'Total: ' + all.length,
        '',
        ...all.map((video) => video.code + ' — ' + video.title),
      ].join('\n');
      return ctx.replyWithDocument(
        { source: Buffer.from(content, 'utf8'), filename: 'videos-without-screenshots.txt' },
        { caption: '🖼️ Export complete: ' + all.length + ' videos have no screenshot.' },
      );
    } catch (err) {
      console.error('[MissingThumbnails] Export failed:', err);
      return ctx.reply('❌ Could not export the missing screenshot list.');
    }
  });

  controllerBot.action('admin:missedcodes', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    return showMissedCodes(ctx, 1, true);
  });

  controllerBot.command('missedcodes', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    const requestedPage = Number(ctx.message.text.trim().split(/\s+/)[1] || '1');
    const page = Number.isInteger(requestedPage) ? Math.max(1, requestedPage) : 1;
    return showMissedCodes(ctx, page);
  });

  controllerBot.action(/^missedcodes:page:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    return showMissedCodes(ctx, Math.max(1, Number(ctx.match[1]) || 1), true);
  });

  controllerBot.action(/^missedcodes:add:([A-Z0-9_-]{1,40})$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    const code = normalizeCode(ctx.match[1]);
    await ctx.answerCbQuery('Starting manual post…');
    await setAdminSession(ctx.from!.id, 'post', 'awaiting_manual_title', { code });
    return ctx.reply(`✍️ Enter the title for <code>${escapeHtml(code)}</code>, or /cancel to stop.`, { parse_mode: 'HTML' });
  });

  controllerBot.action(/^missedcodes:thumb:([A-Z0-9_-]{1,40})$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    const code = normalizeCode(ctx.match[1]);
    await ctx.answerCbQuery('Waiting for thumbnail…');
    await setAdminSession(ctx.from!.id, 'missed_thumbnail', 'awaiting_photo_or_url', { code });
    return ctx.reply(
      `🖼️ Send a thumbnail photo for <code>${escapeHtml(code)}</code>, or send an HTTP(S) image URL. The image will be stored in the dump channel and linked to the existing video record.\n\nUse /cancel to stop.`,
      { parse_mode: 'HTML' },
    );
  });

  controllerBot.command('payments', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    try {
      const payments = await listPremiumPayments(20);
      if (!payments.length) return ctx.reply('💳 No Premium payments recorded yet.');
      const lines = payments.map((p, i) =>
        `${i + 1}. 👤 <code>${p.telegram_user_id}</code> · 💎 ${p.duration_days}d · ⭐ ${p.amount_stars} · ${escapeHtml(new Date(p.created_at).toLocaleString())}`
      );
      return ctx.reply(
        '💳 <b>Recent Premium Payments</b>\n\n' + lines.join('\n'),
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Monetization', 'admin:monetization')]]) },
      );
    } catch (err) {
      console.error('[Payment] List failed:', err);
      return ctx.reply('❌ Could not load payment history.');
    }
  });

  controllerBot.command('promos', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const pageArg = Number(ctx.message.text.trim().split(/\s+/)[1] || '1');
    const page = Number.isInteger(pageArg) ? Math.max(1, Math.min(pageArg, 1000)) : 1;
    try {
      const promos = await listPromoCodes(50);
      if (!promos.length) {
        return ctx.reply('🎟️ <b>No promo codes yet</b>\n\nUse the button below to create your first promo with a step-by-step wizard.', {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('➕ Create Promo', 'promos:create_help')],
            [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
          ]),
        });
      }

      const pageSize = 10;
      const pageCount = Math.max(1, Math.ceil(promos.length / pageSize));
      const safePage = Math.min(page, pageCount);
      const pageItems = promos.slice((safePage - 1) * pageSize, safePage * pageSize);
      const now = Date.now();
      const lines = pageItems.map((p, i) => {
        const reward = p.reward_type === 'unlimited'
          ? `∞ Unlimited · ${p.reward_days}d`
          : `${p.reward_plan === 'premium' ? '💎 Premium' : '⚡ Semi Premium'} · ${p.reward_days}d`;
        const exhausted = p.max_uses !== null && p.used_count >= p.max_uses;
        const expired = Boolean(p.expires_at && new Date(p.expires_at).getTime() <= now);
        const status = !p.is_active ? '⛔ Disabled' : expired ? '⌛ Expired' : exhausted ? '🚫 Exhausted' : '🟢 Active';
        const usage = p.max_uses === null
          ? `${p.used_count}/∞ used`
          : `${p.used_count}/${p.max_uses} used · ${Math.max(0, p.max_uses - p.used_count)} left`;
        const expiry = p.expires_at ? new Date(p.expires_at).toLocaleString() : 'No expiry';
        return `${(safePage - 1) * pageSize + i + 1}. <code>${escapeHtml(p.code)}</code>\n   ${status} · ${reward}\n   👥 ${usage}\n   ⏰ ${escapeHtml(expiry)}`;
      });

      const active = promos.filter(p => p.is_active && (!p.expires_at || new Date(p.expires_at).getTime() > now) && (p.max_uses === null || p.used_count < p.max_uses)).length;
      const exhausted = promos.filter(p => p.max_uses !== null && p.used_count >= p.max_uses).length;
      const text = `🎟️ <b>Promo Manager</b>\nPage ${safePage}/${pageCount} · Showing ${pageItems.length} of latest ${promos.length}\n🟢 Available: ${active} · 🚫 Exhausted: ${exhausted}\n\n` + lines.join('\n\n');
      const rows = [];
      if (safePage > 1 || safePage < pageCount) {
        const nav = [];
        if (safePage > 1) nav.push(Markup.button.callback('⬅️ Previous', `promos:page:${safePage - 1}`));
        if (safePage < pageCount) nav.push(Markup.button.callback('Next ➡️', `promos:page:${safePage + 1}`));
        rows.push(nav);
      }
      rows.push([Markup.button.callback('➕ Create Promo', 'promos:create_help')]);
      rows.push([Markup.button.callback('⬅️ Admin Center', 'settings:main')]);
      return ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
    } catch (err) {
      console.error('[Promo] List failed:', err);
      return ctx.reply('❌ Could not load promo codes.');
    }
  });

  controllerBot.action(/^promos:page:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const page = Math.max(1, Number(ctx.match[1]) || 1);
    // Re-run the command handler's rendering using the requested page.
    const promos = await listPromoCodes(50);
    if (!promos.length) return ctx.reply('🎟️ No promo codes found.');
    const pageSize = 10;
    const pageCount = Math.max(1, Math.ceil(promos.length / pageSize));
    const safePage = Math.min(page, pageCount);
    const pageItems = promos.slice((safePage - 1) * pageSize, safePage * pageSize);
    const now = Date.now();
    const lines = pageItems.map((p, i) => {
      const reward = p.reward_type === 'unlimited' ? `∞ Unlimited · ${p.reward_days}d` : `${p.reward_plan === 'premium' ? '💎 Premium' : '⚡ Semi Premium'} · ${p.reward_days}d`;
      const exhausted = p.max_uses !== null && p.used_count >= p.max_uses;
      const expired = Boolean(p.expires_at && new Date(p.expires_at).getTime() <= now);
      const status = !p.is_active ? '⛔ Disabled' : expired ? '⌛ Expired' : exhausted ? '🚫 Exhausted' : '🟢 Active';
      const usage = p.max_uses === null ? `${p.used_count}/∞ used` : `${p.used_count}/${p.max_uses} used · ${Math.max(0, p.max_uses - p.used_count)} left`;
      const expiry = p.expires_at ? new Date(p.expires_at).toLocaleString() : 'No expiry';
      return `${(safePage - 1) * pageSize + i + 1}. <code>${escapeHtml(p.code)}</code>\n   ${status} · ${reward}\n   👥 ${usage}\n   ⏰ ${escapeHtml(expiry)}`;
    });
    const active = promos.filter(p => p.is_active && (!p.expires_at || new Date(p.expires_at).getTime() > now) && (p.max_uses === null || p.used_count < p.max_uses)).length;
    const exhausted = promos.filter(p => p.max_uses !== null && p.used_count >= p.max_uses).length;
    const text = `🎟️ <b>Promo Manager</b>\nPage ${safePage}/${pageCount} · Showing ${pageItems.length} of latest ${promos.length}\n🟢 Available: ${active} · 🚫 Exhausted: ${exhausted}\n\n` + lines.join('\n\n');
    const rows: any[] = [];
    if (safePage > 1 || safePage < pageCount) {
      const nav = [];
      if (safePage > 1) nav.push(Markup.button.callback('⬅️ Previous', `promos:page:${safePage - 1}`));
      if (safePage < pageCount) nav.push(Markup.button.callback('Next ➡️', `promos:page:${safePage + 1}`));
      rows.push(nav);
    }
    rows.push([Markup.button.callback('➕ Create Promo', 'promos:create_help')]);
    rows.push([Markup.button.callback('⬅️ Admin Center', 'settings:main')]);
    return ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }).catch(() =>
      ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) })
    );
  });

  controllerBot.action('promos:create_help', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from!.id, 'promo_create', 'awaiting_code', {});
    return ctx.reply(
      '➕ <b>Create Promo — Step 1 of 5</b>\n\nEnter a promo code, or send <code>AUTO</code> to generate one.\n\nCode must be 3–64 characters using letters, numbers, hyphens, or underscores.\nSend /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]) },
    );
  });

  controllerBot.action('promos:wizard:uses:unlimited', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const session = await getAdminSession(ctx.from!.id);
    if (session?.action !== 'promo_create' || session.step !== 'awaiting_uses') {
      return ctx.answerCbQuery('This promo wizard expired. Start again.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from!.id, 'promo_create', 'awaiting_expiry', { ...(session.payload || {}), maxUses: null });
    return ctx.reply('➕ <b>Create Promo — Step 5 of 5</b>\n\nEnter an expiry date/time in ISO format, or choose no expiry.', {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('♾️ No Expiry', 'promos:wizard:expiry:none')], [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]),
    });
  });

  controllerBot.action('promos:wizard:expiry:none', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const session = await getAdminSession(ctx.from!.id);
    if (session?.action !== 'promo_create' || session.step !== 'awaiting_expiry') {
      return ctx.answerCbQuery('This promo wizard expired. Start again.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    const payload: Record<string, any> = { ...(session.payload || {}), expiresAt: null };
    await setAdminSession(ctx.from!.id, 'promo_create', 'awaiting_confirmation', payload);
    const rewardText = payload.reward === 'unlimited' ? 'Unlimited access' : payload.reward === 'premium' ? 'Premium' : 'Semi Premium';
    const codeText = payload.code === 'AUTO' ? 'Auto-generated on confirmation' : escapeHtml(String(payload.code || ''));
    return ctx.reply(
      `🧾 <b>Review Promo</b>\n\n🎟️ Code: <code>${codeText}</code>\n🎁 Reward: <b>${rewardText}</b>\n📅 Duration: <b>${payload.days} day(s)</b>\n👥 Max uses: <b>${payload.maxUses ?? 'Unlimited'}</b>\n⏰ Expiry: <b>No expiry</b>\n\nConfirm to create this promo.`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm & Create', 'promos:wizard:confirm')], [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]) },
    );
  });

  controllerBot.action(/^promos:wizard:reward:(premium|semi_premium|unlimited)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const reward = ctx.match[1];
    const session = await getAdminSession(ctx.from!.id);
    if (session?.action !== 'promo_create' || session.step !== 'awaiting_reward') {
      return ctx.answerCbQuery('This promo wizard expired. Start again.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from!.id, 'promo_create', 'awaiting_days', { ...(session.payload || {}), reward });
    return ctx.reply('➕ <b>Create Promo — Step 3 of 5</b>\n\nHow many days should the reward last? Send a whole number from <code>1</code> to <code>3650</code>.', {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]),
    });
  });

  controllerBot.action('promos:wizard:confirm', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const session = await getAdminSession(ctx.from!.id);
    if (session?.action !== 'promo_create' || session.step !== 'awaiting_confirmation') {
      return ctx.answerCbQuery('This promo confirmation expired. Start again.', { show_alert: true });
    }
    await ctx.answerCbQuery('Creating promo…');
    const payload = session.payload || {};
    const codeInput = String(payload.code || '');
    const code = codeInput === 'AUTO' ? `PC-${randomBytes(5).toString('hex').toUpperCase()}` : codeInput;
    const reward = String(payload.reward || '');
    const days = Number(payload.days);
    const maxUses = payload.maxUses === null ? null : Number(payload.maxUses);
    const expiresAt = payload.expiresAt ? String(payload.expiresAt) : null;
    const rewardType = reward === 'unlimited' ? 'unlimited' : 'plan';
    const rewardPlan = rewardType === 'plan' ? reward as 'premium' | 'semi_premium' : null;
    try {
      const ok = await createPromoCode(code, rewardType, rewardPlan, days, maxUses, expiresAt, ctx.from!.id);
      if (!ok) return ctx.reply('❌ Promo was not created. The code may already exist. Start again with Create Promo.');
      await clearAdminSession(ctx.from!.id);
      const rewardText = rewardType === 'unlimited' ? `∞ Unlimited access for ${days} day(s)` : `${rewardPlan === 'premium' ? '💎 Premium' : '⚡ Semi Premium'} for ${days} day(s)`;
      return ctx.reply(
        `✅ <b>Promo created</b>\n\n🎟️ Code: <code>${escapeHtml(code)}</code>\n🎁 Reward: <b>${rewardText}</b>\n👥 Uses: <b>${maxUses ?? 'Unlimited'}</b>\n⏰ Expiry: <b>${expiresAt ? escapeHtml(new Date(expiresAt).toLocaleString()) : 'No expiry'}</b>`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🎟️ View Promo Manager', 'promos:page:1')], [Markup.button.callback('➕ Create Another', 'promos:create_help')]]) },
      );
    } catch (err) {
      console.error('[Promo] Wizard create failed:', err);
      return ctx.reply('❌ Failed to create promo: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action('promos:wizard:cancel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery('Cancelled');
    await clearAdminSession(ctx.from!.id);
    return ctx.reply('Promo creation cancelled.', { ...Markup.inlineKeyboard([[Markup.button.callback('🎟️ Promo Manager', 'promos:page:1')]]) });
  });
  controllerBot.command('deactivatepromo', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const code = ctx.message.text.trim().split(/\s+/)[1]?.trim();
    if (!code) return ctx.reply('Usage: /deactivatepromo <CODE>');
    try {
      const ok = await setPromoCodeActive(code, false);
      return ctx.reply(ok ? `✅ Promo <code>${escapeHtml(code.toUpperCase())}</code> deactivated.` : '❌ Promo code not found.', { parse_mode: 'HTML' });
    } catch (err) {
      console.error('[Promo] Deactivate failed:', err);
      return ctx.reply('❌ Could not deactivate promo code.');
    }
  });

  controllerBot.command('activatepromo', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const code = ctx.message.text.trim().split(/\s+/)[1]?.trim();
    if (!code) return ctx.reply('Usage: /activatepromo <CODE>');
    try {
      const ok = await setPromoCodeActive(code, true);
      return ctx.reply(ok ? `✅ Promo <code>${escapeHtml(code.toUpperCase())}</code> activated.` : '❌ Promo code not found.', { parse_mode: 'HTML' });
    } catch (err) {
      console.error('[Promo] Activate failed:', err);
      return ctx.reply('❌ Could not activate promo code.');
    }
  });

  controllerBot.command('createpromo', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');

    const parts = ctx.message.text.trim().split(/\s+/);
    const requestedCode = (parts[1] || '').trim().toUpperCase();
    const reward = (parts[2] || '').toLowerCase();
    const days = Number(parts[3]);
    const maxUsesRaw = parts[4];
    const expiryRaw = parts[5];

    if (!requestedCode || !['premium', 'semi_premium', 'unlimited'].includes(reward) ||
        !Number.isInteger(days) || days < 1 || days > 3650) {
      return ctx.reply(
        'Usage:\n/createpromo <CODE|AUTO> <premium|semi_premium|unlimited> <days:1-3650> [max_uses|-] [expiry_iso|-]\n\nExamples:\n/createpromo WELCOME30 premium 30 100\n/createpromo AUTO semi_premium 7 1\n/createpromo AUTO unlimited 3 - 2026-12-31T23:59:59Z'
      );
    }

    if (requestedCode !== 'AUTO' && !/^[A-Z0-9_-]{3,64}$/.test(requestedCode)) {
      return ctx.reply('❌ Code must be 3–64 characters using only A–Z, 0–9, underscore, or hyphen.');
    }

    const maxUses = maxUsesRaw && maxUsesRaw !== '-' ? Number(maxUsesRaw) : null;
    if (maxUses !== null && (!Number.isSafeInteger(maxUses) || maxUses <= 0 || maxUses > 1000000)) {
      return ctx.reply('❌ max_uses must be between 1 and 1,000,000, or use - for unlimited uses.');
    }

    let expiresAt: string | null = null;
    if (expiryRaw && expiryRaw !== '-') {
      const parsed = new Date(expiryRaw);
      if (Number.isNaN(parsed.getTime())) return ctx.reply('❌ Invalid expiry. Use ISO format, e.g. 2026-12-31T23:59:59Z.');
      if (parsed.getTime() <= Date.now()) return ctx.reply('❌ Expiry must be a future date and time.');
      expiresAt = parsed.toISOString();
    }

    const code = requestedCode === 'AUTO' ? `PC-${randomBytes(5).toString('hex').toUpperCase()}` : requestedCode;
    const rewardType = reward === 'unlimited' ? 'unlimited' : 'plan';
    const rewardPlan = rewardType === 'plan' ? reward as 'premium' | 'semi_premium' : null;

    try {
      const ok = await createPromoCode(code, rewardType, rewardPlan, days, maxUses, expiresAt, ctx.from!.id);
      if (!ok) return ctx.reply('❌ Promo was not created. The code may already exist or the reward settings were rejected.');
      const rewardText = rewardType === 'unlimited' ? `∞ Unlimited access for ${days} day(s)` : `${rewardPlan === 'premium' ? '💎 Premium' : '⚡ Semi Premium'} for ${days} day(s)`;
      return ctx.reply(
        `✅ <b>Promo created</b>\n\n🎟️ Code: <code>${escapeHtml(code)}</code>\n🎁 Reward: <b>${rewardText}</b>\n👥 Uses: <b>${maxUses ?? 'Unlimited'}</b>\n⏰ Expiry: <b>${expiresAt ? escapeHtml(new Date(expiresAt).toLocaleString()) : 'No expiry'}</b>\n\n<i>Share the code with eligible users. Each Telegram user can redeem it once.</i>`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🎟️ View Promo Manager', 'promos:page:1')]]) },
      );
    } catch (err) {
      console.error('[Promo] Create failed:', err);
      return ctx.reply('❌ Failed to create promo code. Please check the database migration and try again.');
    }
  });

  controllerBot.command('createpromos', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const parts = ctx.message.text.trim().split(/\s+/);
    const count = Number(parts[1]);
    const reward = (parts[2] || '').toLowerCase();
    const days = Number(parts[3]);
    const maxUsesRaw = parts[4];
    const expiryRaw = parts[5];

    if (!Number.isInteger(count) || count < 1 || count > 50 ||
        !['premium', 'semi_premium', 'unlimited'].includes(reward) ||
        !Number.isInteger(days) || days < 1 || days > 3650) {
      return ctx.reply('Usage:\n/createpromos <count:1-50> <premium|semi_premium|unlimited> <days:1-3650> [max_uses_per_code|-] [expiry_iso|-]\n\nExample: /createpromos 10 premium 30 1');
    }
    const maxUses = maxUsesRaw && maxUsesRaw !== '-' ? Number(maxUsesRaw) : null;
    if (maxUses !== null && (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000000)) {
      return ctx.reply('❌ max_uses_per_code must be 1–1,000,000 or - for unlimited uses.');
    }
    let expiresAt: string | null = null;
    if (expiryRaw && expiryRaw !== '-') {
      const parsed = new Date(expiryRaw);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        return ctx.reply('❌ Expiry must be a valid future date/time in ISO format.');
      }
      expiresAt = parsed.toISOString();
    }
    const rewardType = reward === 'unlimited' ? 'unlimited' : 'plan';
    const rewardPlan = rewardType === 'plan' ? reward as 'premium' | 'semi_premium' : null;
    const created: string[] = [];
    let failed = 0;
    for (let i = 0; i < count; i++) {
      const code = `PC-${randomBytes(6).toString('hex').toUpperCase()}`;
      try {
        if (await createPromoCode(code, rewardType, rewardPlan, days, maxUses, expiresAt, ctx.from!.id)) created.push(code);
        else failed++;
      } catch (err) {
        failed++;
        console.warn('[Promo] Batch creation failed for one code:', err instanceof Error ? err.message : String(err));
      }
    }
    const lines = created.map((code, i) => `${i + 1}. <code>${escapeHtml(code)}</code>`);
    const message = `🎟️ <b>Promo batch complete</b>\n\n✅ Created: <b>${created.length}/${count}</b>\n❌ Failed: <b>${failed}</b>\n🎁 Reward: <b>${rewardType === 'unlimited' ? 'Unlimited' : rewardPlan}</b> · ${days} day(s)\n👥 Uses per code: <b>${maxUses ?? 'Unlimited'}</b>${expiresAt ? `\n⏰ Expires: <b>${escapeHtml(new Date(expiresAt).toLocaleString())}</b>` : ''}\n\n${lines.join('\n')}`;
    return ctx.reply(message.slice(0, 4000), { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🎟️ View Promo Manager', 'promos:page:1')]]) });
  });
  controllerBot.command('user', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const userId = Number(ctx.message.text.trim().split(/\s+/)[1]);
    if (!Number.isSafeInteger(userId)) return ctx.reply('Usage: /user <telegram_user_id>');
    try {
      const dashboard = await getUserDashboard(userId);
      if (!dashboard) return ctx.reply('❌ User not found.');
      const plan = dashboard.plan === 'premium' ? '💎 Premium' : dashboard.plan === 'semi_premium' ? '⚡ Semi Premium' : '🆓 Free';
      const expiry = dashboard.plan_expires_at ? new Date(dashboard.plan_expires_at).toLocaleString() : '—';
      const bonus = dashboard.unlimited_until ? new Date(dashboard.unlimited_until).toLocaleString() : '—';
      return ctx.reply(
        '👤 <b>User Details</b>\n\n' +
        `🆔 ID: <code>${userId}</code>\n` +
        `⭐ Plan: <b>${plan}</b>\n` +
        `📅 Plan expiry: <b>${escapeHtml(expiry)}</b>\n` +
        `🎁 Unlimited bonus: <b>${escapeHtml(bonus)}</b>\n` +
        `🎬 Today: <b>${dashboard.daily_used}/${dashboard.daily_limit}</b>\n` +
        `🤝 Referrals: <b>${dashboard.completed_referral_count}/${dashboard.referral_count}</b>`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Admin Center', 'settings:main')]]) },
      );
    } catch (err) {
      return ctx.reply('❌ Could not load user: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.command('setquota', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const parts = ctx.message.text.trim().split(/\\s+/).slice(1);
    try {
      // Keep the original two-number command working, while also allowing one-plan edits.
      if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
        const free = Number(parts[0]);
        const semiPremium = Number(parts[1]);
        if (![free, semiPremium].every(value => Number.isInteger(value) && value >= 0 && value <= 100000)) {
          return ctx.reply('Usage: /setquota <free_limit> <semi_premium_limit>\nExample: /setquota 20 40');
        }
        await setDownloadQuotaSettings({ free, semi_premium: semiPremium });
      } else if (parts.length === 2 && /^(free|semi_premium)$/i.test(parts[0]) && /^\d+$/.test(parts[1])) {
        const plan = parts[0].toLowerCase() as 'free' | 'semi_premium';
        const value = Number(parts[1]);
        if (!Number.isInteger(value) || value < 0 || value > 100000) {
          return ctx.reply('Quota must be a whole number from 0 to 100000.');
        }
        const current = await getDownloadQuotaSettings();
        await setDownloadQuotaSettings({ ...current, [plan]: value });
      } else {
        return ctx.reply(
          'Usage:\n/setquota <free_limit> <semi_premium_limit>\n/setquota free <limit>\n/setquota semi_premium <limit>\n\nExample: /setquota 20 40',
        );
      }

      const saved = await getDownloadQuotaSettings();
      return ctx.reply(
        '✅ <b>Download quotas saved</b>\n\n' +
        `🆓 Free: <b>${saved.free}/day</b>\n` +
        `⚡ Semi Premium: <b>${saved.semi_premium}/day</b>\n` +
        '💎 Premium: <b>Unlimited</b>',
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      console.error('[Quota] Update failed:', err);
      return ctx.reply('❌ Could not save quota settings: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.command('quota', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    return showQuotaPlanMenu(ctx);
  });

  controllerBot.command('setplan', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const parts = ctx.message.text.trim().split(/\s+/);
    const userId = Number(parts[1]);
    const plan = parts[2] as 'free' | 'semi_premium' | 'premium';
    if (!Number.isSafeInteger(userId) || !['free', 'semi_premium', 'premium'].includes(plan)) {
      return ctx.reply('Usage: /setplan <telegram_user_id> <free|semi_premium|premium>');
    }
    const ok = await setUserPlan(userId, plan);
    return ctx.reply(ok ? `✅ User ${userId} set to ${plan}.` : '❌ User not found.');
  });

  deliveryBot?.command('premium', async (ctx) => {
    return sendPremiumStore(ctx);
  });

  controllerBot.command('premiumadmin', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    return showPremiumPackageManager(ctx);
  });

  deliveryBot?.command('promo', async (ctx) => {
    if (!ctx.from) return;
    const parts = ctx.message.text.trim().split(/\s+/);
    const code = parts[1]?.trim();
    if (!code) return ctx.reply('🎟️ <b>Redeem a promo code</b>\n\nUse <code>/promo YOUR_CODE</code> to apply a code.\n\nCodes are case-insensitive and can be redeemed once per account.', { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('📊 My Dashboard', 'user:plan')]]) });

    try {
      const result = await redeemPromoCode(ctx.from.id, code);
      if (!result.success) {
        return ctx.reply(`❌ ${escapeHtml(result.message)}`, { parse_mode: 'HTML' });
      }

      const reward = result.reward_type === 'unlimited'
        ? `∞ Unlimited access for ${result.reward_days} day(s)`
        : `${result.reward_plan === 'premium' ? '💎 Premium' : '⚡ Semi Premium'} for ${result.reward_days} day(s)`;

      return ctx.reply(
        `🎉 <b>Promo redeemed!</b>\n\n🎟️ Code: <code>${escapeHtml(code.toUpperCase())}</code>\n🎁 Reward: <b>${reward}</b>\n📅 Until: <b>${result.expires_at ? escapeHtml(new Date(result.expires_at).toLocaleString()) : 'active'}</b>`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('📊 My Dashboard', 'user:plan')]]) },
      );
    } catch (err) {
      console.error('[Promo] Redemption failed:', err);
      return ctx.reply('⚠️ Could not redeem this promo code right now. Please try again later.');
    }
  });

  deliveryBot?.command('plan', async (ctx) => {
    if (!ctx.from) return;
    return sendUserPlan(ctx);
  });

  deliveryBot?.command('referral', async (ctx) => {
    if (!ctx.from) return;
    return sendReferralInfo(deliveryBot!, ctx);
  });

  // 6. Admin user blocking commands
  controllerBot.command('block', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply('Unauthorized.');
    }

    const parts = ctx.message.text.split(' ');
    const targetId = parseInt(parts[1], 10);
    if (!targetId || isNaN(targetId)) {
      return ctx.reply('Usage: /block <telegram_user_id>');
    }

    await setUserBlocked(targetId, true);
    return ctx.reply(`User ${targetId} has been blocked.`);
  });

  controllerBot.command('unblock', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply('Unauthorized.');
    }

    const parts = ctx.message.text.split(' ');
    const targetId = parseInt(parts[1], 10);
    if (!targetId || isNaN(targetId)) {
      return ctx.reply('Usage: /unblock <telegram_user_id>');
    }

    await setUserBlocked(targetId, false);
    return ctx.reply(`User ${targetId} has been unblocked.`);
  });

  // 7. Admin broadcast command (web dashboard is the primary UI)
  controllerBot.command('broadcast', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    if (activeBotBroadcast) return ctx.reply('⚠️ A broadcast is already running. Use /cancelbroadcast to stop it.');
    const message = ctx.message.text.replace(/^\/broadcast\s*/i, '').trim();
    if (!message) return ctx.reply('Usage: /broadcast <message>');

    const run = { adminId: ctx.from.id, cancelled: false };
    activeBotBroadcast = run;
    let sent = 0;
    let failed = 0;
    let total = 0;
    let cursor: number | null = null;
    let status: Awaited<ReturnType<typeof ctx.reply>> | null = null;

    try {
      status = await ctx.reply('📣 Broadcast started.\n✅ Sent: 0\n❌ Failed: 0');
      do {
        const page: { userIds: number[]; nextCursor: number | null } = await getBroadcastRecipientPage(cursor, 200);
        total += page.userIds.length;
        for (let i = 0; i < page.userIds.length && !run.cancelled; i += 20) {
          const batch = page.userIds.slice(i, i + 20);
          await Promise.all(batch.map(async (userId: number) => {
            try {
              await withTelegramRetry(() => controllerBot.telegram.sendMessage(userId, message), { label: `broadcast:${userId}` });
              sent++;
            } catch (error) {
              if (classifyTelegramError(error).kind === 'blocked') {
                try { await setUserBlocked(userId, true); } catch { /* continue */ }
              }
              failed++;
            }
          }));

          try {
            await ctx.telegram.editMessageText(
              status.chat.id,
              status.message_id,
              undefined,
              `📣 <b>Broadcast in progress</b>\n\n👥 Scanned: ${total}\n✅ Sent: ${sent}\n❌ Failed: ${failed}`,
              { parse_mode: 'HTML' },
            );
          } catch { /* progress updates are best-effort */ }

          if (i + 20 < page.userIds.length && !run.cancelled) {
            await new Promise(resolve => setTimeout(resolve, 800));
          }
        }
        cursor = page.nextCursor;
      } while (cursor !== null && !run.cancelled);

      const summary = `${run.cancelled ? '⏹ <b>Broadcast cancelled</b>' : '✅ <b>Broadcast finished</b>'}\n\n👥 Scanned: ${total}\n📨 Processed: ${sent + failed}\n✅ Sent: ${sent}\n❌ Failed: ${failed}`;
      if (status) {
        try {
          await ctx.telegram.editMessageText(status.chat.id, status.message_id, undefined, summary, { parse_mode: 'HTML' });
        } catch {
          await ctx.reply(summary, { parse_mode: 'HTML' });
        }
      }
    } catch (error) {
      console.error('[Broadcast] Failed:', error);
      await ctx.reply('⚠️ Broadcast stopped: ' + escapeHtml(error instanceof Error ? error.message : String(error)));
    } finally {
      if (activeBotBroadcast === run) activeBotBroadcast = null;
    }
  });

  controllerBot.command('cancelbroadcast', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    if (!activeBotBroadcast) return ctx.reply('There is no active broadcast.');
    if (activeBotBroadcast.adminId !== ctx.from?.id) return ctx.reply('Only the admin who started this broadcast can cancel it.');
    activeBotBroadcast.cancelled = true;
    return ctx.reply('⏹ Cancellation requested. The current batch will finish first.');
  });

  controllerBot.command('jobs', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    try {
      const jobs = await getRecentJobs(undefined, 15);
      if (!jobs.length) return ctx.reply('⚙️ No index jobs found.');
      const lines = jobs.map(j => `#${j.id} · <code>${escapeHtml(j.code)}</code> · <b>${j.status}</b> · attempts ${j.attempts}${j.error ? '\n   ❌ ' + escapeHtml(j.error.slice(0, 120)) : ''}`);
      return ctx.reply('⚙️ <b>Recent Index Jobs</b>\n\n' + lines.join('\n'), { parse_mode: 'HTML' });
    } catch (err: unknown) {
      return ctx.reply('❌ ' + (err instanceof Error ? err.message : String(err)));
    }
  });

  controllerBot.command('retryjob', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const id = Number(ctx.message.text.split(/\s+/)[1]);
    if (!Number.isInteger(id)) return ctx.reply('Usage: /retryjob <job_id>');
    try {
      const job = await retryJob(id);
      return ctx.reply(`🔄 Job #${job.id} for ${job.code} has been queued again.`);
    } catch (err: unknown) {
      return ctx.reply('❌ ' + (err instanceof Error ? err.message : String(err)));
    }
  });

  controllerBot.command('test', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const code = normalizeCode(ctx.message.text.replace(/^\/test\s*/i, ''));
    if (!code) return ctx.reply('Usage: /test <JAV-CODE>');
    try {
      const metadata = await javtifulProvider.getMetadata(code);
      return ctx.reply(`🧪 <b>Javtiful Test</b>\n\n<b>Code:</b> <code>${escapeHtml(metadata.code)}</code>\n<b>Title:</b> ${escapeHtml(metadata.title)}\n<b>Actresses:</b> ${escapeHtml(metadata.actresses.join(', ') || 'N/A')}\n<b>Studio:</b> ${escapeHtml(metadata.studio || 'N/A')}\n<b>Duration:</b> ${escapeHtml(metadata.duration || 'N/A')}\n<b>Date:</b> ${escapeHtml(metadata.date || 'N/A')}\n<b>Genres:</b> ${escapeHtml(metadata.genres.join(', ') || 'N/A')}`, { parse_mode: 'HTML' });
    } catch (err: unknown) {
      return ctx.reply('❌ Provider test failed: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.command('addfs', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const raw = ctx.message.text.replace(/^\/addfs\s*/i, '').trim();
    const parts = raw.split('|').map(v => v.trim());
    const channelId = parts[0];
    const requestMode = /^(true|yes|1)$/i.test((parts[1] || '').replace(/^request\s*:\s*/i, ''));
    if (!channelId) return ctx.reply('Usage: /addfs <channel_id> [| request:true|false]');
    try {
      const invite = await createForceSubInviteLink(controllerBot, channelId, requestMode);
      const channel = await upsertForceSubChannel({
        channelId,
        title: invite.title,
        inviteLink: invite.inviteLink,
        requestMode,
        isActive: true,
      });
      return ctx.reply(
        `✅ <b>Force-sub channel added</b>\n\n📢 <b>${escapeHtml(channel.title)}</b>\n🆔 <code>${escapeHtml(channel.channel_id)}</code>\n🔗 <code>${escapeHtml(channel.invite_link || '')}</code>\n📨 Request mode: <b>${channel.request_mode ? 'ON' : 'OFF'}</b>\n\nYou can change request mode below.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback(channel.request_mode ? '📨 Turn Request Mode OFF' : '📨 Turn Request Mode ON', `settings:forcesub:request:${channel.id}`)],
            [Markup.button.callback('⬅️ Force-sub Settings', 'settings:forcesub')],
          ]),
        },
      );
    } catch (err: unknown) {
      return ctx.reply('❌ Could not add channel. Make sure the controllerBot is an administrator and can create invite links.\n\n' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.command('removefs', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized.');
    const id = ctx.message.text.split(/\s+/)[1];
    if (!id) return ctx.reply('Usage: /removefs <channel_record_id>');
    try { await deleteForceSubChannel(id); return ctx.reply('✅ Force-sub channel removed.'); }
    catch (err: unknown) { return ctx.reply('❌ ' + (err instanceof Error ? err.message : String(err))); }
  });

  deliveryBot?.command('help', async (ctx) => {
    return ctx.reply([
      '<b>Help</b>',
      '',
      'Send a code or keyword to search.',
      '',
      'Commands',
      '',
      '/start',
      '/help',
      '/plan',
      '/premium',
      '/promo &lt;CODE&gt;',
      '/referral',
      '/leaderboard'
    ].join('\n'), { parse_mode: 'HTML' });
  });

  // Admin command center
  controllerBot.command('settings', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    return showAdminSettings(ctx);
  });

  async function configureNotificationChannel(ctx: any, type: 'join' | 'notfound', channelId: string) {
    const key = type === 'join' ? 'notification_join_premium_channel' : 'notification_not_found_channel';
    try {
      const me = await ctx.telegram.getMe();
      const chat = await ctx.telegram.getChat(channelId);
      const member = await ctx.telegram.getChatMember(channelId, me.id);
      if (!['administrator', 'creator'].includes(member.status) ||
          (member.status === 'administrator' && 'can_post_messages' in member && member.can_post_messages === false)) {
        return ctx.reply('❌ The controllerBot must be an administrator with permission to post in that channel.');
      }
      await setSetting(key, String(chat.id));
      await clearAdminSession(ctx.from.id);
      return ctx.reply('✅ <b>Destination saved</b>\n\n📡 Channel: <code>' + escapeHtml(chat.id) +
        '</code>\n\nSend a test notification to verify delivery.',
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
          [Markup.button.callback('🧪 Send Test Notification', 'notifications:test:' + type)],
          [Markup.button.callback('⚙️ Notification Settings', 'settings:notifications')],
        ]) });
    } catch (err) {
      console.warn('[NotificationSettings] Channel validation failed:', err instanceof Error ? err.message : String(err));
      return ctx.reply('❌ Could not validate that channel. Check the ID, add the controllerBot as an administrator with posting permission, and try again.');
    }
  }

  controllerBot.command('setjoinchannel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    const value = 'text' in ctx.message ? ctx.message.text.replace(/^\/setjoinchannel(?:@\w+)?\s*/i, '').trim() : '';
    if (value.toLowerCase() === 'off') {
      await setSetting('notification_join_premium_channel', '');
      return ctx.reply('🔕 User and Premium notifications disabled.');
    }
    if (!/^-?\d+$/.test(value)) return ctx.reply('Usage: /setjoinchannel <channel_id> or /setjoinchannel off');
    return configureNotificationChannel(ctx, 'join', value);
  });

  controllerBot.command('setnotfoundchannel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    const value = 'text' in ctx.message ? ctx.message.text.replace(/^\/setnotfoundchannel(?:@\w+)?\s*/i, '').trim() : '';
    if (value.toLowerCase() === 'off') {
      await setSetting('notification_not_found_channel', '');
      return ctx.reply('🔕 Not-found notifications disabled.');
    }
    if (!/^-?\d+$/.test(value)) return ctx.reply('Usage: /setnotfoundchannel <channel_id> or /setnotfoundchannel off');
    return configureNotificationChannel(ctx, 'notfound', value);
  });

  controllerBot.command('notificationchannels', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    return renderNotificationSettings(ctx, false);
  });

  async function showHistoricalIndexer(ctx: any, edit = true) {
    const [status, sources, recentJobs] = await Promise.all([
      getHistoricalIndexerStatus(), listHistoricalSources(8), listRecentHistoricalJobs(5),
    ]);
    const activeJob = recentJobs.find(job => job.status === 'running' || job.status === 'queued' || job.status === 'paused');
    const sourceLines = sources.length
      ? sources.map((source, index) =>
          `${index + 1}. ${escapeHtml(source.title || source.source_username || source.source_chat_id)} · ${source.is_active ? '🟢' : '⚪'}`
        )
      : ['No source channels added yet.'];
    const jobLines = recentJobs.length
      ? recentJobs.map(job => {
          const icon = job.status === 'completed' ? '✅' : job.status === 'failed' ? '❌' :
            job.status === 'running' ? '🔄' : job.status === 'paused' ? '⏸' :
            job.status === 'cancelled' ? '🛑' : '⏳';
          const anchor = Number(job.end_message_id || 0);
          const current = Number(job.last_processed_message_id || 0);
          const percent = anchor > 0 ? Math.min(100, current / anchor * 100).toFixed(1) : '0.0';
          return `${icon} <b>#${job.id}</b> · ${escapeHtml(job.status)}` +
            `\n   Scanned ${job.scanned_count.toLocaleString()} · Indexed ${job.indexed_count.toLocaleString()}` +
            `\n   Duplicate ${job.duplicate_count.toLocaleString()} · Skipped ${job.skipped_count.toLocaleString()} · Errors ${job.failed_count.toLocaleString()}` +
            (job.status === 'running' ? `\n   Progress: ${percent}% · Message ${current.toLocaleString()}/${anchor.toLocaleString()}` : '') +
            (job.error ? `\n   ⚠️ ${escapeHtml(job.error.slice(0, 140))}` : '');
        }).join('\n')
      : 'No indexing jobs yet.';
    const dumpId = String(config.dumpChatId || '').trim();
    const internalId = dumpId.replace(/^-100/, '');
    const dumpUrl = /^-100\d+$/.test(dumpId) ? `https://t.me/c/${internalId}` : `https://t.me/${dumpId.replace(/^@/, '')}`;
    const body =
      '🕘 <b>HISTORICAL INDEXER</b>\n━━━━━━━━━━━━━━━━━━━━\n\n' +
      '⚙️ Status: <b>' + (status.enabled ? '🟢 ENABLED' : '⏸ STOPPED') + '</b>\n' +
      '📡 Sources: <b>' + sources.length + '</b>\n' +
      '⏳ Queued: <b>' + status.queued + '</b> · 🔄 Running: <b>' + status.running + '</b>\n' +
      '⏸ Paused: <b>' + status.paused + '</b> · ❌ Failed: <b>' + status.failed + '</b> · 🛑 Cancelled: <b>' + status.cancelled + '</b>\n' +
      '✅ Completed: <b>' + status.completed + '</b> · 📦 Total: <b>' + status.total + '</b>\n\n' +
      '<b>Source channels</b>\n' + sourceLines.join('\n') + '\n\n' +
      '<b>Recent indexing jobs</b>\n' + jobLines + '\n\n' +
      '<i>Forward the latest post from a source channel when adding it. The worker scans older message IDs in original order and forwards available posts to the dump channel.</i>';
    const rows: any[] = [
      [Markup.button.callback('➕ Add source channel', 'admin:history:add'), Markup.button.url('📂 View dump channel', dumpUrl)],
    ];
    if (status.enabled) {
      rows.push([Markup.button.callback('🛑 Stop indexing', 'admin:history:stop')]);
    } else {
      rows.push([Markup.button.callback('▶️ Start indexing', 'admin:history:start')]);
    }
    if (activeJob) rows.push([Markup.button.callback('❌ Cancel current job #' + activeJob.id, 'admin:history:cancel:' + activeJob.id)]);
    rows.push([Markup.button.callback('📋 Manage source channels', 'admin:history:sources')]);
    rows.push([Markup.button.callback('🔄 Refresh', 'admin:history'), Markup.button.callback('⬅️ Admin Center', 'settings:main')]);
    const keyboard = Markup.inlineKeyboard(rows);
    if (edit && ctx.callbackQuery) {
      try {
        return await ctx.editMessageText(body, { parse_mode: 'HTML', ...keyboard });
      } catch (error) {
        if (error instanceof Error && /message is not modified/i.test(error.message)) return;
        throw error;
      }
    }
    return ctx.reply(body, { parse_mode: 'HTML', ...keyboard });
  }

  controllerBot.command('history', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    try { return await showHistoricalIndexer(ctx, false); }
    catch (error) {
      return ctx.reply('❌ Could not load historical indexer: ' + escapeHtml(error instanceof Error ? error.message : String(error)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action('admin:history', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    try { return await showHistoricalIndexer(ctx); }
    catch (error) {
      return ctx.reply('❌ Could not load historical indexer: ' + escapeHtml(error instanceof Error ? error.message : String(error)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action('admin:history:start', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    try {
      await startHistoricalIndexer();
      await ctx.answerCbQuery('Indexing started.');
      return showHistoricalIndexer(ctx);
    } catch (error) {
      await ctx.answerCbQuery('Could not start indexing.', { show_alert: true });
      return ctx.reply('❌ ' + escapeHtml(error instanceof Error ? error.message : String(error)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action('admin:history:stop', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    try {
      const result = await cancelHistoricalIndexer();
      await pauseHistoricalIndexer();
      await ctx.answerCbQuery('Stop requested. Current batch will checkpoint first.');
      await ctx.reply(
        '🛑 <b>Historical indexing stopped</b>\n\nQueued jobs cancelled: <b>' + result.cancelled +
        '</b>\nRunning jobs stopping after the current batch: <b>' + result.stopping + '</b>',
        { parse_mode: 'HTML' },
      );
      return showHistoricalIndexer(ctx, false);
    } catch (error) {
      await ctx.answerCbQuery('Could not stop indexing.', { show_alert: true });
      return ctx.reply('❌ ' + escapeHtml(error instanceof Error ? error.message : String(error)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action(/^admin:history:cancel:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    try {
      const jobId = Number(ctx.match[1]);
      const result = await cancelHistoricalIndexer(jobId);
      await ctx.answerCbQuery('Cancellation requested.');
      await ctx.reply(
        '❌ <b>Job #' + jobId + '</b>\n\nQueued/paused cancelled: <b>' + result.cancelled +
        '</b>\nRunning job will stop after its current batch: <b>' + result.stopping + '</b>',
        { parse_mode: 'HTML' },
      );
      return showHistoricalIndexer(ctx, false);
    } catch (error) {
      await ctx.answerCbQuery('Could not cancel job.', { show_alert: true });
      return ctx.reply('❌ ' + escapeHtml(error instanceof Error ? error.message : String(error)), { parse_mode: 'HTML' });
    }
  });

  controllerBot.action('admin:history:add', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await setAdminSession(ctx.from!.id, 'historical_source_add', 'awaiting_channel');
    await ctx.answerCbQuery();
    return ctx.reply(
      '➕ <b>Add Historical Source</b>\n\nForward the <b>latest post</b> from the channel you want to index. I will identify its channel and message ID, then forward older available posts into the existing dump channel.\n\nThe Admin Bot must be an administrator in both the source channel and dump channel, with permission to post in the dump channel. No user session is needed.\n\nSend /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:history:add:cancel')]]) },
    );
  });

  controllerBot.action('admin:history:add:cancel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await clearAdminSession(ctx.from!.id);
    await ctx.answerCbQuery('Cancelled.');
    return showHistoricalIndexer(ctx, false);
  });

  controllerBot.action('admin:history:sources', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const sources = await listHistoricalSources(20);
    await ctx.answerCbQuery();
    const rows = sources.map((source) => [
      Markup.button.callback(
        `📥 ${(source.title || source.source_username || source.source_chat_id).slice(0, 28)}`,
        `admin:history:queue:${source.id}`,
      ),
    ]);
    rows.push([Markup.button.callback('➕ Add another channel', 'admin:history:add')]);
    rows.push([Markup.button.callback('🔄 Refresh sources', 'admin:history:sources'), Markup.button.callback('⬅️ History', 'admin:history')]);
    return ctx.reply(
      '<b>SELECT CHANNELS TO INDEX</b>\n\nTap a channel to queue its full history. You can return here and select additional channels; active jobs are not duplicated.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) },
    );
  });

  controllerBot.action(/^admin:history:queue:([0-9a-f-]{36})$/i, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await setAdminSession(ctx.from!.id, 'historical_source_add', 'awaiting_channel', { sourceId: ctx.match[1] });
    await ctx.answerCbQuery('Forward a recent post from this channel.');
    return ctx.reply(
      '📡 <b>Forward a recent post</b> from the selected source channel. The post identifies the channel and starting message; older available posts will be forwarded into the dump channel.\n\nThe Admin Bot must be an administrator in the source and dump channels.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:history:add:cancel')]]) },
    );
  });

  controllerBot.command('admin', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply('Unauthorized: Admin access required.');
    return showAdminSettings(ctx);
  });

  controllerBot.action('settings:main', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return showAdminSettings(ctx);
  });

  async function getDeliveryBotDisplayStatus(): Promise<{ label: string; detail: string }> {
    if (!isDeliveryBotConfigured || !configuredDeliveryToken) {
      return { label: '⚪ Not configured', detail: 'Add a delivery bot to enable user-facing delivery.' };
    }
    if (deliveryStartInProgress) return { label: '🟡 Starting', detail: 'Telegram connection is being initialized.' };
    if (deliveryRecoveryTimer) return { label: '🟠 Offline · retry scheduled', detail: 'Automatic recovery is waiting before the next attempt.' };
    if (!deliveryBotInstance || !isDeliveryBotActive) {
      return { label: '🔴 Offline', detail: 'The delivery bot is not currently receiving updates.' };
    }
    try {
      const me = await deliveryBotInstance.telegram.getMe();
      if (isWebhookActive) {
        const webhook = await deliveryBotInstance.telegram.getWebhookInfo();
        if (!webhook.url) return { label: '🔴 Offline', detail: 'Webhook is not registered with Telegram.' };
        return { label: '🟢 Running · Webhook', detail: '@' + (me.username || 'unknown') + ' · pending updates: ' + webhook.pending_update_count };
      }
      return { label: '🟢 Running · Long polling', detail: '@' + (me.username || 'unknown') + ' · Telegram API reachable.' };
    } catch (error) {
      isDeliveryBotActive = false;
      if (!isWebhookActive) scheduleDeliveryBotRecovery();
      return { label: '🔴 Offline', detail: 'Telegram health check failed: ' + (error instanceof Error ? error.message : String(error)).slice(0, 180) };
    }
  }

  async function showDeliveryBotSettings(ctx: any, edit = true) {
    const bots = await getDeliveryBots();
    const activeId = await getActiveDeliveryBotId();
    const runtime = getBotRuntimeStatus();
    const active = bots.find((bot) => bot.id === activeId) || null;
    const deliveryStatus = await getDeliveryBotDisplayStatus();
    const lines = [
      '🚚 <b>DELIVERY BOT MANAGER</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      '',
      '🤖 <b>Configured:</b> ' + bots.length,
      '🟢 <b>Selected:</b> ' + (active ? escapeHtml(active.name) : 'None'),
      '⚙️ <b>Status:</b> ' + deliveryStatus.label,
      '<i>' + escapeHtml(deliveryStatus.detail) + '</i>',
      '🧩 <b>Controller:</b> ' + (runtime.controllerActive ? '🟢 Online' : '🔴 Offline'),
      '',
      '<i>Only the selected bot handles user-facing commands and video delivery. Switching is manual.</i>',
      '',
    ];
    if (!bots.length) lines.push('No delivery bots configured yet.');
    const rows: any[] = [];
    for (const bot of bots) {
      const selected = bot.id === activeId;
      lines.push((selected ? '🟢 ' : '⚪ ') + '<b>' + escapeHtml(bot.name) + '</b>' +
        (bot.username ? ' · @' + escapeHtml(bot.username) : '') + (selected ? ' <i>(selected)</i>' : ''));
      rows.push([
        Markup.button.callback((selected ? '🟢 Selected: ' : '⚪ Use: ') + bot.name.slice(0, 18), 'deliverybot:select:' + bot.id),
        Markup.button.callback('🗑️', 'deliverybot:remove:confirm:' + bot.id),
      ]);
    }
    rows.push([Markup.button.callback('➕ Add Delivery Bot', 'deliverybot:add')]);
    if (active) rows.push([Markup.button.callback('🔄 Restart Selected Bot', 'deliverybot:restart')]);
    rows.push([Markup.button.callback('🔄 Refresh Status', 'settings:deliverybot')]);
    rows.push([Markup.button.callback('⬅️ Admin Center', 'settings:main')]);
    const message = lines.join('\n');
    const options = { parse_mode: 'HTML' as const, ...Markup.inlineKeyboard(rows) };
    if (edit && ctx.callbackQuery) return ctx.editMessageText(message, options).catch(() => ctx.reply(message, options));
    return ctx.reply(message, options);
  }

  controllerBot.action('settings:deliverybot', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    try { return await showDeliveryBotSettings(ctx, true); }
    catch (err) {
      console.error('[DeliveryBot] Could not load manager:', err);
      return ctx.reply('❌ Could not load Delivery Bot Manager.');
    }
  });

  controllerBot.action('deliverybot:add', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Admin access required.', { show_alert: true });
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from.id, 'delivery_bot_token', 'awaiting_token');
    return ctx.reply(
      '➕ <b>Add Delivery Bot</b>\n\nSend the bot token from @BotFather in your next message.\nThe token message will be deleted after receipt.\n\nSend /cancel to cancel.',
      { parse_mode: 'HTML' },
    );
  });

  controllerBot.action(/^deliverybot:select:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const id = ctx.match[1];
    if (id === await getActiveDeliveryBotId()) {
      await ctx.answerCbQuery('This bot is already selected.');
      return showDeliveryBotSettings(ctx, true);
    }
    try {
      await selectDeliveryBot(id);
      await ctx.answerCbQuery('Switching delivery bot…');
      const started = await restartDeliveryRuntime();
      if (!started) return ctx.reply('⚠️ Bot selected, but runtime could not restart. Check logs and refresh status.');
      return showDeliveryBotSettings(ctx, true);
    } catch (err) {
      console.error('[DeliveryBot] Selection failed:', err);
      return ctx.answerCbQuery('Could not select this bot.', { show_alert: true });
    }
  });

  controllerBot.action(/^deliverybot:remove:confirm:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const id = ctx.match[1];
    const bot = (await getDeliveryBots()).find((item) => item.id === id);
    if (!bot) return ctx.answerCbQuery('Bot not found.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '⚠️ <b>Remove delivery bot?</b>\n\n🤖 <b>' + escapeHtml(bot.name) + '</b>' +
      (bot.username ? ' · @' + escapeHtml(bot.username) : '') + '\n\nThis removes its saved configuration. Continue?',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🗑️ Yes, remove', 'deliverybot:remove:' + id)],
        [Markup.button.callback('↩️ Cancel', 'settings:deliverybot')],
      ]) },
    );
  });

  controllerBot.action(/^deliverybot:remove:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    try {
      const result = await removeDeliveryBot(ctx.match[1]);
      await ctx.answerCbQuery('Delivery bot removed.');
      const started = await restartDeliveryRuntime();
      if (!started && result.active) return ctx.reply('⚠️ Bot removed and next bot selected, but runtime restart failed. Check logs.');
      return showDeliveryBotSettings(ctx, true);
    } catch (err) {
      console.error('[DeliveryBot] Removal failed:', err);
      return ctx.answerCbQuery('Could not remove this bot.', { show_alert: true });
    }
  });

  controllerBot.action('deliverybot:restart', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      await ctx.answerCbQuery('Admin access required.', { show_alert: true }).catch(() => undefined);
      return;
    }
    // Acknowledge Telegram's callback immediately, before any database/network work.
    await ctx.answerCbQuery('Restarting delivery bot…').catch(() => undefined);
    try {
      const started = await restartDeliveryRuntime();
      const status = await getDeliveryBotDisplayStatus();
      if (!started || !status.label.startsWith('🟢')) {
        await ctx.reply('⚠️ Delivery bot restart was not confirmed. ' + status.label + '\n' + status.detail);
      } else {
        await ctx.reply('✅ Delivery bot restarted and health-checked successfully.');
      }
      return showDeliveryBotSettings(ctx, true);
    } catch (error) {
      console.error('[DeliveryBot] Manual restart failed:', error);
      await ctx.reply('⚠️ Delivery bot restart failed: ' + (error instanceof Error ? error.message : String(error)).slice(0, 250)).catch(() => undefined);
      return showDeliveryBotSettings(ctx, true).catch(() => undefined);
    }
  });

  controllerBot.action('admin:overview', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return showAdminSettings(ctx);
  });
  async function renderNotificationSettings(ctx: any, edit = true) {
    const joinChannel = await getSetting<string>('notification_join_premium_channel', '');
    const notFoundChannel = await getSetting<string>('notification_not_found_channel', '');
    const status = (id: string) => id ? '🟢 <b>Configured</b> · <code>' + escapeHtml(id) + '</code>' : '⚪ <i>Not configured</i>';
    const text =
      '🔔 <b>NOTIFICATION CENTER</b>\n━━━━━━━━━━━━━━━━━━━━\n\n' +
      '👥 <b>User & Premium Alerts</b>\nNew users and premium purchases\n' + status(joinChannel) + '\n\n' +
      '🔎 <b>Not-Found Search Alerts</b>\nSearches with no matching video\n' + status(notFoundChannel) + '\n\n' +
      'Choose a notification type to configure it. The controllerBot must be an administrator with permission to post.';
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('👥 Configure User Alerts', 'notifications:configure:join')],
      [Markup.button.callback('🔎 Configure Not-Found Alerts', 'notifications:configure:notfound')],
      [Markup.button.callback('📊 View Current Configuration', 'notifications:refresh')],
      [Markup.button.callback('❌ Close', 'notifications:close')],
      [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
    ]);
    if (edit) return ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard });
    return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }

  async function notificationKey(type: string): Promise<string> {
    return type === 'join' ? 'notification_join_premium_channel' : 'notification_not_found_channel';
  }

  async function renderNotificationType(ctx: any, type: 'join' | 'notfound', edit = true) {
    const key = await notificationKey(type);
    const channel = await getSetting<string>(key, '');
    const title = type === 'join' ? '👥 USER & PREMIUM ALERTS' : '🔎 NOT-FOUND SEARCH ALERTS';
    const description = type === 'join'
      ? 'Receive alerts for new users and premium purchases.'
      : 'Receive alerts when a search returns no matching videos.';
    const text = title + '\n━━━━━━━━━━━━━━━━━━━━\n\n' + description +
      '\n\n📡 <b>Destination:</b> ' + escapeHtml(channel || 'Not configured') +
      '\n\nChoose how to configure this destination.\n\n💡 Add the controllerBot as an administrator with permission to post messages.';
    const buttons: any[] = [
      [Markup.button.callback('🆔 Enter Channel ID', 'notifications:input:' + type)],
      [Markup.button.callback('🔗 Forward Channel Post', 'notifications:forward:' + type)],
    ];
    if (channel) {
      buttons.push([Markup.button.callback('🧪 Test Notification', 'notifications:test:' + type)]);
      buttons.push([Markup.button.callback('🔕 Disable Notifications', 'notifications:disable:' + type)]);
    }
    buttons.push([Markup.button.callback('↩️ Back to Notification Center', 'settings:notifications')]);
    const keyboard = Markup.inlineKeyboard(buttons);
    if (edit) return ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard });
    return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }

  controllerBot.action('settings:notifications', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await ctx.answerCbQuery();
    return renderNotificationSettings(ctx, true);
  });

  controllerBot.action('notifications:refresh', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await ctx.answerCbQuery('Configuration refreshed.');
    return renderNotificationSettings(ctx, true);
  });

  controllerBot.action(/^notifications:configure:(join|notfound)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await ctx.answerCbQuery();
    return renderNotificationType(ctx, ctx.match[1] as 'join' | 'notfound', true);
  });

  controllerBot.action(/^notifications:input:(join|notfound)$/, async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const type = ctx.match[1] as 'join' | 'notfound';
    await setAdminSession(ctx.from.id, 'notification_channel', 'awaiting_channel', { type });
    await ctx.answerCbQuery();
    return ctx.reply('🆔 <b>Set Destination Channel</b>\n\n' +
      (type === 'join' ? 'User & Premium Alerts' : 'Not-Found Search Alerts') +
      '\n\nSend the channel ID (for example <code>-1001234567890</code>), or forward a post from that channel.\n\n' +
      'Make sure the controllerBot is an administrator with permission to post. Send /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'notifications:cancel')]]) });
  });

  controllerBot.action(/^notifications:forward:(join|notfound)$/, async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const type = ctx.match[1] as 'join' | 'notfound';
    await setAdminSession(ctx.from.id, 'notification_channel', 'awaiting_channel', { type, expectForward: true });
    await ctx.answerCbQuery();
    return ctx.reply('🔗 <b>Forward a Channel Post</b>\n\nForward any post from the destination channel to this chat. Telegram must identify the original channel for this to work.\n\nSend /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'notifications:cancel')]]) });
  });

  controllerBot.action('notifications:cancel', async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await clearAdminSession(ctx.from.id);
    await ctx.answerCbQuery('Setup cancelled.');
    return renderNotificationSettings(ctx, false);
  });

  controllerBot.action(/^notifications:disable:(join|notfound)$/, async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const type = ctx.match[1] as 'join' | 'notfound';
    await ctx.answerCbQuery();
    return ctx.reply('⚠️ <b>Disable notifications?</b>\n\n' +
      (type === 'join' ? 'New-user and premium-purchase alerts' : 'Not-found search alerts') +
      ' will stop being sent.\n\nAre you sure?',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Confirm Disable', 'notifications:disableconfirm:' + type)],
        [Markup.button.callback('↩️ Cancel', 'notifications:configure:' + type)],
      ]) });
  });

  controllerBot.action(/^notifications:disableconfirm:(join|notfound)$/, async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const type = ctx.match[1] as 'join' | 'notfound';
    await setSetting(await notificationKey(type), '');
    await clearAdminSession(ctx.from.id);
    await ctx.answerCbQuery('Notifications disabled.');
    return renderNotificationType(ctx, type, false);
  });

  controllerBot.action(/^notifications:test:(join|notfound)$/, async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    const type = ctx.match[1] as 'join' | 'notfound';
    const channel = await getSetting<string>(await notificationKey(type), '');
    if (!channel) return ctx.answerCbQuery('Configure a destination first.', { show_alert: true });
    try {
      const me = await ctx.telegram.getMe();
      const member = await ctx.telegram.getChatMember(channel, me.id);
      if (!['administrator', 'creator'].includes(member.status) ||
          (member.status === 'administrator' && 'can_post_messages' in member && member.can_post_messages === false)) {
        return ctx.answerCbQuery('The controllerBot must be an administrator with permission to post.', { show_alert: true });
      }
      await ctx.telegram.sendMessage(channel, '🧪 <b>Test Notification</b>\n\n' +
        (type === 'join' ? 'User & Premium Alerts are configured correctly.' : 'Not-Found Search Alerts are configured correctly.') +
        '\n\n<i>This is a test message from PiratecultJAV.</i>', { parse_mode: 'HTML' });
      await ctx.answerCbQuery('Test notification sent.');
      return ctx.reply('✅ Test notification delivered to <code>' + escapeHtml(channel) + '</code>.', {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('↩️ Back to Settings', 'notifications:configure:' + type)]]),
      });
    } catch (err) {
      console.warn('[NotificationSettings] Test delivery failed:', err instanceof Error ? err.message : String(err));
      return ctx.answerCbQuery('Test failed. Check the channel ID and controllerBot permissions.', { show_alert: true });
    }
  });

  controllerBot.action('notifications:close', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.deleteMessage().catch(() => undefined);
  });

  deliveryBot?.action('referral:dismiss', async (ctx) => {
    await ctx.answerCbQuery('No pressure 😎 Invite friends whenever you feel like it.');
    return ctx.deleteMessage().catch(() => undefined);
  });


  async function showQuotaPlanMenu(ctx: any, edit = false) {
    const q = await getDownloadQuotaSettings();
    const text =
      '📥 <b>Download Quotas</b>\n\n' +
      `🆓 Free: <b>${q.free}/day</b>\n` +
      `⚡ Semi Premium: <b>${q.semi_premium}/day</b>\n` +
      '💎 Premium: <b>Unlimited</b>\n\n' +
      'Select a plan to edit its quota.';
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('🆓 Free', 'admin:quota:plan:free')],
      [Markup.button.callback('⚡ Semi Premium', 'admin:quota:plan:semi_premium')],
      [Markup.button.callback('💎 Premium', 'admin:quota:plan:premium')],
      [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
    ]);
    if (edit && ctx.callbackQuery) return ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard });
    return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }

  controllerBot.action('admin:quota', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    try {
      return await showQuotaPlanMenu(ctx, true);
    } catch (err) {
      console.error('[Quota] Could not render quota menu:', err);
      return ctx.reply('❌ Could not load download quotas.');
    }
  });

  controllerBot.action(/^admin:quota:plan:(free|semi_premium|premium)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    try {
      const plan = ctx.match[1] as 'free' | 'semi_premium' | 'premium';
      const q = await getDownloadQuotaSettings();
      const title = plan === 'free' ? '🆓 Free Plan' : plan === 'semi_premium' ? '⚡ Semi Premium Plan' : '💎 Premium Plan';
      const current = plan === 'free' ? q.free : plan === 'semi_premium' ? q.semi_premium : null;
      const body = plan === 'premium'
        ? `💎 <b>Premium Plan</b>\n\nQuota: <b>Unlimited</b>`
        : `${title}\n\nCurrent quota: <b>${current}/day</b>`;
      const rows: any[] = [];
      if (plan !== 'premium') rows.push([Markup.button.callback('✏️ Edit Quota', `admin:quota:edit:${plan}`)]);
      rows.push([Markup.button.callback('⬅️ All Plans', 'admin:quota')]);
      return await ctx.editMessageText(body, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
    } catch (err) {
      console.error('[Quota] Could not open plan:', err);
      return ctx.reply('❌ Could not open that quota plan. Please try again.');
    }
  });

  controllerBot.action(/^admin:quota:edit:(free|semi_premium)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    try {
      const plan = ctx.match[1] as 'free' | 'semi_premium';
      const q = await getDownloadQuotaSettings();
      const current = plan === 'free' ? q.free : q.semi_premium;
      const title = plan === 'free' ? '🆓 Free Plan' : '⚡ Semi Premium Plan';
      const values = [0, 10, 20, 30, 40, 50, 75, 100, 150, 200];
      const rows: any[] = [];
      for (let i = 0; i < values.length; i += 2) {
        rows.push(values.slice(i, i + 2).map(value =>
          Markup.button.callback(value === 0 ? '🚫 0/day' : `${value}/day`, `admin:quota:save:${plan}:${value}`)
        ));
      }
      rows.push([Markup.button.callback('⌨️ Custom Number', `admin:quota:custom:${plan}`)]);
      rows.push([Markup.button.callback('⬅️ Back', `admin:quota:plan:${plan}`)]);
      return await ctx.editMessageText(
        `✏️ <b>Edit ${title}</b>\n\nCurrent limit: <b>${current}/day</b>\n\nChoose a new limit or enter a custom number.`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) },
      );
    } catch (err) {
      console.error('[Quota] Could not open quota editor:', err);
      return ctx.reply('❌ Could not open the quota editor. Please try again.');
    }
  });

  controllerBot.action(/^admin:quota:save:(free|semi_premium):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const plan = ctx.match[1] as 'free' | 'semi_premium';
    const value = Number(ctx.match[2]);
    if (!Number.isInteger(value) || value < 0 || value > 100000) return ctx.answerCbQuery('Invalid quota.');
    await ctx.answerCbQuery('Saving…');
    let saved: { free: number; semi_premium: number };
    try {
      const q = await getDownloadQuotaSettings();
      await setDownloadQuotaSettings({ ...q, [plan]: value });
      saved = await getDownloadQuotaSettings();
      if (saved[plan] !== value) throw new Error('The database did not return the new quota value.');
    } catch (err) {
      console.error('[Quota] Save button failed:', err);
      return ctx.reply('❌ Could not save quota: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
    }

    const label = plan === 'free' ? 'Free' : 'Semi Premium';
    try {
      return await ctx.editMessageText(
        `✅ <b>${label} quota saved</b>\n\nNew limit: <b>${value}/day</b>`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
          [Markup.button.callback('✏️ Edit Again', `admin:quota:edit:${plan}`)],
          [Markup.button.callback('📥 All Plans', 'admin:quota')],
        ]) },
      );
    } catch (err) {
      console.warn('[Quota] Saved, but could not edit confirmation message:', err);
      return ctx.reply(`✅ ${label} quota saved: ${value}/day.`, { ...Markup.inlineKeyboard([
        [Markup.button.callback('✏️ Edit Again', `admin:quota:edit:${plan}`)],
        [Markup.button.callback('📥 All Plans', 'admin:quota')],
      ]) });
    }
  });

  controllerBot.action(/^admin:quota:custom:(free|semi_premium)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const plan = ctx.match[1] as 'free' | 'semi_premium';
    const label = plan === 'free' ? 'Free' : 'Semi Premium';
    try {
      await setAdminSession(ctx.from.id, 'quota', 'awaiting_value', { plan });
      return ctx.reply(
        `⌨️ <b>Custom ${label} quota</b>\n\nSend a whole number from <code>0</code> to <code>100000</code>.\nSend /cancel to cancel.`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:quota:cancel_custom')]]) },
      );
    } catch (err) {
      console.error('[Quota] Could not start custom editor:', err);
      return ctx.reply('❌ Could not start custom quota editing. Please try again.');
    }
  });

  controllerBot.action('admin:quota:cancel_custom', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery('Cancelled');
    await clearAdminSession(ctx.from.id);
    return showQuotaPlanMenu(ctx);
  });

  controllerBot.action('admin:monetization', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const packages = await getPremiumPackages(true);
    const packageLines = packages.length
      ? packages.map(pkg => `${pkg.active ? '🟢' : '🔴'} ${escapeHtml(pkg.label)} · ${pkg.days}d · ${pkg.stars} ⭐`).join('\n')
      : 'No packages configured.';
    return ctx.editMessageText(
      '💰 <b>Monetization</b>\n\n<b>Premium packages</b>\n' + packageLines + '\n\n' +
      '🎟️ Promo codes: <code>/createpromo</code>\n' +
      '👤 Manual plan assignment: <code>/setplan</code>\n' +
      '📥 Daily quotas: <code>/setquota</code>.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('💎 Manage Premium Plans', 'admin:premium_packages')],
          [Markup.button.callback('🎟️ Promo Help', 'admin:promo_help'), Markup.button.callback('📋 Promo List', 'admin:promos')],
          [Markup.button.callback('⬅️ Back', 'settings:main')],
        ]),
      },
    );
  });

  async function showPremiumPackageManager(ctx: any) {
    const packages = await getPremiumPackages(true);
    const lines = packages.length
      ? packages.map(pkg => `${pkg.active ? '🟢 Active' : '🔴 Disabled'} · <b>${escapeHtml(pkg.label)}</b> — ${pkg.days} days / ${pkg.stars} ⭐`).join('\n')
      : 'No packages configured.';
    const rows: any[] = [[Markup.button.callback('➕ Create Custom Package', 'admin:premium_package:add')]];
    for (const pkg of packages) {
      rows.push([
        Markup.button.callback(`✏️ Edit ${pkg.days}d`, `admin:premium_package:edit:${pkg.days}`),
        Markup.button.callback(pkg.active ? `🔴 Disable ${pkg.days}d` : `🟢 Enable ${pkg.days}d`, `admin:premium_package:toggle:${pkg.days}`),
      ]);
      rows.push([Markup.button.callback(`🗑️ Remove ${pkg.days}d`, `admin:premium_package:remove_confirm:${pkg.days}`)]);
    }
    rows.push([Markup.button.callback('⬅️ Monetization', 'admin:monetization')]);
    const text = '💎 <b>Premium Plan Manager</b>\n\nCreate custom durations and Stars prices, edit labels/prices, or enable/disable packages.\n\n' + lines + '\n\n<i>Customers only see active packages.</i>';
    if (ctx.callbackQuery) {
      return ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }).catch(() =>
        ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) })
      );
    }
    return ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  }

  controllerBot.action('admin:premium_packages', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return showPremiumPackageManager(ctx);
  });

  controllerBot.action('admin:premium_package:add', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await setAdminSession(ctx.from!.id, 'premium_package', 'awaiting_create');
    await ctx.answerCbQuery();
    return ctx.reply('➕ <b>Create Premium package</b>\n\nSend: <code>DAYS STARS LABEL</code>\nExample: <code>14 90 14 Days</code>\n\nDays: 1–3650 · Stars: 1–1000000 · Label: up to 32 characters.\nUse /cancel to abort.', { parse_mode: 'HTML' });
  });

  controllerBot.action(/^admin:premium_package:edit:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const days = Number(ctx.match[1]);
    const pkg = (await getPremiumPackages(true)).find(item => item.days === days);
    if (!pkg) return ctx.answerCbQuery('Package not found.', { show_alert: true });
    await setAdminSession(ctx.from!.id, 'premium_package', 'awaiting_edit', { previousDays: days });
    await ctx.answerCbQuery();
    return ctx.reply(`✏️ <b>Edit ${escapeHtml(pkg.label)}</b>\n\nSend: <code>NEW_DAYS STARS LABEL</code>\nCurrent: <code>${pkg.days} ${pkg.stars} ${escapeHtml(pkg.label)}</code>\nExample: <code>30 150 30 Days</code>\n\nUse /cancel to abort.`, { parse_mode: 'HTML' });
  });

  controllerBot.action(/^admin:premium_package:toggle:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    try {
      const ok = await togglePremiumPackage(Number(ctx.match[1]));
      if (!ok) return ctx.answerCbQuery('Package not found.', { show_alert: true });
      await ctx.answerCbQuery('Package status updated.');
      return showPremiumPackageManager(ctx);
    } catch (err) {
      return ctx.answerCbQuery(err instanceof Error ? err.message : 'Could not update package.', { show_alert: true });
    }
  });

  controllerBot.action(/^admin:premium_package:remove_confirm:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const days = Number(ctx.match[1]);
    const pkg = (await getPremiumPackages(true)).find(item => item.days === days);
    if (!pkg) return ctx.answerCbQuery('Package not found.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageText(`⚠️ <b>Remove Premium package?</b>\n\n${escapeHtml(pkg.label)} · ${pkg.days} days · ${pkg.stars} ⭐\n\nExisting payments are not changed, but new customers won't be able to select this package.`, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🗑️ Yes, remove', `admin:premium_package:remove:${days}`)],
        [Markup.button.callback('⬅️ Cancel', 'admin:premium_packages')],
      ]),
    });
  });

  controllerBot.action(/^admin:premium_package:remove:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    try {
      const ok = await removePremiumPackage(Number(ctx.match[1]));
      await ctx.answerCbQuery(ok ? 'Package removed.' : 'Package not found.');
      return showPremiumPackageManager(ctx);
    } catch (err) {
      return ctx.answerCbQuery(err instanceof Error ? err.message : 'Could not remove package.', { show_alert: true });
    }
  });

  controllerBot.action('admin:promos', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const promos = await listPromoCodes(20);
    const lines = promos.length
      ? promos.map((p, i) => {
          const reward = p.reward_type === 'unlimited' ? `∞ ${p.reward_days}d unlimited` : `${p.reward_plan} ${p.reward_days}d`;
          const usage = p.max_uses === null ? `${p.used_count}/∞` : `${p.used_count}/${p.max_uses}`;
          return `${i + 1}. <code>${escapeHtml(p.code)}</code> · ${p.is_active ? '🟢 Active' : '🔴 Off'} · ${reward} · ${usage}`;
        })
      : ['No promo codes.'];
    return ctx.editMessageText('🎟️ <b>Promo Codes</b>\n\n' + lines.join('\n') + '\n\nUse <code>/activatepromo CODE</code> or <code>/deactivatepromo CODE</code>.', {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'admin:monetization')]]),
    });
  });

  controllerBot.action('admin:promo_help', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '🎟️ <b>Promo Management</b>\n\n' +
      '<code>/createpromo CODE premium 30 100</code>\n' +
      '<code>/createpromo CODE semi_premium 7</code>\n' +
      '<code>/createpromo CODE unlimited 1 50</code>\n\n' +
      'Optional expiry: add an ISO timestamp as the last argument.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'admin:monetization')]]) },
    );
  });

  controllerBot.action('admin:content', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const jobs = await countJobs();
    return ctx.editMessageText(
      '🎬 <b>Content & Indexing</b>\n\n' +
      'Use these tools to manage the catalog and indexing pipeline.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('📝 Post', 'admin:post_help'), Markup.button.callback('🧪 Test Provider', 'admin:test_help')],
          [Markup.button.callback('⚙️ Jobs', 'admin:jobs'), Markup.button.callback('🕘 History', 'admin:history')],
          [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
        ]),
      },
    );
  });

  controllerBot.action('admin:post_help', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '📝 <b>Post Video</b>\n\nUse <code>/post</code>, enter the JAV code, then send/forward the video.\n\nThe controllerBot fetches metadata, stores the video in the dump channel, and creates/updates the catalog record.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'admin:content')]]) },
    );
  });

  controllerBot.action('admin:test_help', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '🧪 <b>Provider Test</b>\n\nUse <code>/test JAV-CODE</code> to fetch and display provider metadata without publishing a video.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'admin:content')]]) },
    );
  });

  controllerBot.action('admin:jobs', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const jobs = await getRecentJobs(undefined, 10);
    const statusIcon = (status: string) => {
      switch (status) {
        case 'completed': return '✅';
        case 'processing': return '🔄';
        case 'queued': return '⏳';
        case 'failed': return '❌';
        default: return '•';
      }
    };
    const lines = jobs.length
      ? jobs.map(j => `${statusIcon(j.status)} <b>#${j.id}</b>  <code>${escapeHtml(j.code)}</code>  <i>${escapeHtml(j.status)}</i>${j.error ? '\n   ❌ ' + escapeHtml(j.error.slice(0, 100)) : ''}`)
      : ['No recent jobs.'];
    const rows: any[] = [];
    for (const job of jobs) {
      if (job.status === 'failed') rows.push([Markup.button.callback(`🔄 Retry #${job.id}`, `admin:job:retry:${job.id}`)]);
    }
    rows.push([Markup.button.callback('🔄 Refresh', 'admin:jobs'), Markup.button.callback('⬅️ Content', 'admin:content')]);
    return ctx.editMessageText('⚙️ <b>Recent Jobs</b>\n\n' + lines.join('\n'), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(rows),
    });
  });


  // Interactive user management: search by Telegram ID, inspect status, and change plan/block state.
  controllerBot.action('admin:users', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '👥 <b>User Management</b>\n\nSearch a Telegram user ID to view their plan, daily usage, referral activity, and account status.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🔍 Search User', 'admin:users:search')],
        [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
      ]) },
    );
  });

  controllerBot.action('admin:users:search', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from!.id, 'user_lookup', 'awaiting_id');
    return ctx.reply(
      '🔍 <b>Find User</b>\n\nSend the user’s numeric Telegram ID.\nExample: <code>123456789</code>\n\nSend /cancel to stop.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:users:cancel')]]) },
    );
  });

  controllerBot.action('admin:users:cancel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery('Cancelled');
    await clearAdminSession(ctx.from!.id);
    return ctx.editMessageText('👥 <b>User Management</b>\n\nSearch cancelled.', {
      parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🔍 Search User', 'admin:users:search')],
        [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
      ]),
    });
  });

  async function showAdminUserProfile(ctx: any, userId: number) {
    const [user, dashboard] = await Promise.all([getUser(userId), getUserDashboard(userId)]);
    if (!user || !dashboard) {
      const message = '❌ User not found. Check the Telegram ID and try again.';
      if (ctx.callbackQuery) return ctx.editMessageText(message, { ...Markup.inlineKeyboard([
        [Markup.button.callback('🔍 Search Another User', 'admin:users:search')],
        [Markup.button.callback('⬅️ User Management', 'admin:users')],
      ]) });
      return ctx.reply(message, { ...Markup.inlineKeyboard([
        [Markup.button.callback('🔍 Search Another User', 'admin:users:search')],
        [Markup.button.callback('⬅️ User Management', 'admin:users')],
      ]) });
    }

    const planLabel = dashboard.plan === 'premium' ? '💎 Premium' : dashboard.plan === 'semi_premium' ? '⚡ Semi Premium' : '🆓 Free';
    const quota = dashboard.is_unlimited ? 'Unlimited' : String(dashboard.daily_limit);
    const remaining = dashboard.is_unlimited ? '∞' : String(dashboard.daily_remaining);
    const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || (user.username ? '@' + user.username : 'Unknown');
    const text = [
      '👤 <b>User Profile</b>',
      '',
      'Name: <b>' + escapeHtml(displayName) + '</b>',
      'Username: <b>' + escapeHtml(user.username ? '@' + user.username : '—') + '</b>',
      'ID: <code>' + userId + '</code>',
      'Status: <b>' + (user.is_blocked ? '🚫 Blocked' : '🟢 Active') + '</b>',
      'Plan: <b>' + planLabel + '</b>',
      'Daily usage: <b>' + dashboard.daily_used + '/' + quota + '</b>',
      'Remaining today: <b>' + remaining + '</b>',
      'Referrals: <b>' + dashboard.completed_referral_count + '/' + dashboard.referral_count + '</b>',
      dashboard.plan_expires_at ? 'Plan expires: <b>' + escapeHtml(new Date(dashboard.plan_expires_at).toLocaleString()) + '</b>' : '',
    ].filter(Boolean).join('\n');

    const rows: any[] = [
      [
        Markup.button.callback('🆓 Free', 'admin:user:plan:' + userId + ':free'),
        Markup.button.callback('⚡ Semi Premium', 'admin:user:plan:' + userId + ':semi_premium'),
      ],
      [Markup.button.callback('💎 Premium', 'admin:user:plan:' + userId + ':premium')],
      [Markup.button.callback(user.is_blocked ? '🟢 Unblock User' : '🚫 Block User', 'admin:user:block:' + userId + ':' + (user.is_blocked ? '0' : '1'))],
      [Markup.button.callback('🔍 Search Another User', 'admin:users:search')],
      [Markup.button.callback('⬅️ User Management', 'admin:users')],
    ];
    if (ctx.callbackQuery) return ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
    return ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  }

  controllerBot.action(/^admin:user:profile:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    try { return await showAdminUserProfile(ctx, Number(ctx.match[1])); }
    catch (err) { return ctx.reply('❌ Could not load user profile: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' }); }
  });

  controllerBot.action(/^admin:user:plan:(\d+):(free|semi_premium|premium)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const userId = Number(ctx.match[1]);
    const plan = ctx.match[2] as 'free' | 'semi_premium' | 'premium';
    try {
      const ok = await setUserPlan(userId, plan);
      if (!ok) return ctx.answerCbQuery('User not found.', { show_alert: true });
      await ctx.answerCbQuery('Plan updated.');
      return showAdminUserProfile(ctx, userId);
    } catch (err) {
      return ctx.answerCbQuery('Could not update plan: ' + (err instanceof Error ? err.message : 'Unknown error'), { show_alert: true });
    }
  });

  controllerBot.action(/^admin:user:block:(\d+):(0|1)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const userId = Number(ctx.match[1]);
    const shouldBlock = ctx.match[2] === '1';
    try {
      await setUserBlocked(userId, shouldBlock);
      await ctx.answerCbQuery(shouldBlock ? 'User blocked.' : 'User unblocked.');
      return showAdminUserProfile(ctx, userId);
    } catch (err) {
      return ctx.answerCbQuery('Could not update user status: ' + (err instanceof Error ? err.message : 'Unknown error'), { show_alert: true });
    }
  });

  controllerBot.action(/^admin:job:retry:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const jobId = Number(ctx.match[1]);
    try {
      const job = await retryJob(jobId);
      await ctx.answerCbQuery('Job queued again.');
      return ctx.editMessageText('🔄 <b>Job queued again</b>\n\n#' + job.id + ' · <code>' + escapeHtml(job.code) + '</code>', {
        parse_mode: 'HTML', ...Markup.inlineKeyboard([
          [Markup.button.callback('⚙️ View Jobs', 'admin:jobs')],
          [Markup.button.callback('⬅️ Admin Center', 'settings:main')],
        ]),
      });
    } catch (err) {
      return ctx.answerCbQuery('Retry failed: ' + (err instanceof Error ? err.message : 'Unknown error'), { show_alert: true });
    }
  });

  controllerBot.action('admin:system', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '🛠️ <b>System</b>\n\nChoose a system control:',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🗑️ Delete Timer', 'settings:delete_timer')],
          [Markup.button.callback('🛠️ Maintenance', 'settings:maintenance')],
          [Markup.button.callback('🔄 Recovery', 'settings:recovery')],
          [Markup.button.callback('⬅️ Back', 'settings:main')],
        ]),
      },
    );
  });

  controllerBot.action('settings:delete_timer', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const seconds = await getSetting<number>('delete_timer_seconds', 0);
    return ctx.editMessageText('🗑️ *Auto-delete Timer*\n\nCurrent: *' + formatTimer(seconds) + '*\n\nChoose a timer:', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⏱ 10 seconds', 'settings:timer:10'), Markup.button.callback('⏱ 30 seconds', 'settings:timer:30')],
        [Markup.button.callback('⏱ 1 minute', 'settings:timer:60'), Markup.button.callback('⏱ 5 minutes', 'settings:timer:300')],
        [Markup.button.callback('⏱ 10 minutes', 'settings:timer:600'), Markup.button.callback('⏱ 30 minutes', 'settings:timer:1800')],
        [Markup.button.callback('⏱ 1 hour', 'settings:timer:3600'), Markup.button.callback('⏱ 24 hours', 'settings:timer:86400')],
        [Markup.button.callback('🔴 OFF', 'settings:timer:0')],
        [Markup.button.callback('⬅️ Back', 'settings:main')],
      ]),
    });
  });

  controllerBot.action(/^settings:timer:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const seconds = Number.parseInt(ctx.match[1], 10);
    await setSetting('delete_timer_seconds', seconds);
    await ctx.answerCbQuery(seconds > 0 ? 'Timer updated.' : 'Timer disabled.');
    return showAdminSettings(ctx);
  });

  controllerBot.action('settings:broadcast', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    await setAdminSession(ctx.from.id, 'broadcast', 'awaiting_message');
    return ctx.editMessageText('📣 *Broadcast*\n\nSend the message to broadcast to all users.\n\nUse /cancel to abort.', { parse_mode: 'Markdown' });
  });


  controllerBot.action('settings:broadcast:send', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const session = await getAdminSession(ctx.from!.id);
    const message = session?.action === 'broadcast' && session.step === 'awaiting_confirmation'
      ? String(session.payload?.message || '')
      : '';
    if (!message) return ctx.answerCbQuery('Broadcast preview expired. Start again.', { show_alert: true });
    await ctx.answerCbQuery('Broadcast started…');
    await clearAdminSession(ctx.from!.id);
    try {
      let sent = 0, failed = 0, total = 0;
      let cursor: number | null = null;
      do {
        const page: { userIds: number[]; nextCursor: number | null } = await getBroadcastRecipientPage(cursor, 200);
        total += page.userIds.length;
        for (let i = 0; i < page.userIds.length; i += 20) {
          await Promise.all(page.userIds.slice(i, i + 20).map(async (userId: number) => {
            try {
              await withTelegramRetry(() => controllerBot.telegram.sendMessage(userId, message), { label: 'broadcast:' + userId });
              sent++;
            } catch (error) {
              failed++;
              if (classifyTelegramError(error).kind === 'blocked') {
                try { await setUserBlocked(userId, true); } catch { /* continue */ }
              }
            }
          }));
          if (i + 20 < page.userIds.length) await new Promise(resolve => setTimeout(resolve, 800));
        }
        cursor = page.nextCursor;
      } while (cursor !== null);
      return ctx.editMessageText('📣 <b>Broadcast finished</b>\n\n👥 Recipients: <b>' + total + '</b>\n✅ Sent: <b>' + sent + '</b>\n❌ Failed: <b>' + failed + '</b>', {
        parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Admin Center', 'settings:main')]]),
      });
    } catch (err) {
      console.error('[Broadcast] Failed:', err);
      return ctx.editMessageText('❌ Broadcast failed while loading recipients. No further messages were sent.', {
        ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Admin Center', 'settings:main')]]),
      });
    }
  });

  controllerBot.action('settings:broadcast:cancel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await clearAdminSession(ctx.from!.id);
    await ctx.answerCbQuery('Broadcast cancelled.');
    return showAdminSettings(ctx);
  });

  controllerBot.action('settings:forcesub', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const enabled = await getSetting<boolean>('force_sub_enabled', false);
    return showForceSubAdminMenu(ctx);
  });

  controllerBot.action(/^(?:settings:forcesub:test:|fs:ts:)(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const channels = await getAllForceSubChannels();
    const channel = channels.find(ch => ch.id === ctx.match[1]);
    if (!channel) return ctx.answerCbQuery('Channel not found.', { show_alert: true });

    await ctx.answerCbQuery('Testing channel…');
    try {
      const targetBot = deliveryBot || controllerBot;
            const me = await targetBot.telegram.getMe();
      const chat = await controllerBot.telegram.getChat(channel.channel_id);
      const member = await controllerBot.telegram.getChatMember(channel.channel_id, me.id);
      const isAdminInChannel = member.status === 'creator' || member.status === 'administrator';
      const status = member.status;
      const title = 'title' in chat ? String(chat.title || channel.title) : channel.title;
      const inviteState = channel.invite_link ? 'Saved' : 'Missing';
      const result = [
        '🧪 <b>Force-sub Channel Test</b>',
        '',
        '📢 <b>' + escapeHtml(title) + '</b>',
        '🆔 <code>' + escapeHtml(channel.channel_id) + '</code>',
        '',
        (isAdminInChannel ? '✅' : '❌') + ' Bot admin access: <b>' + (isAdminInChannel ? 'OK' : 'NOT ADMIN') + '</b>',
        '🤖 Bot status: <b>' + escapeHtml(status) + '</b>',
        (isAdminInChannel ? '✅' : '⚠️') + ' Membership verification: <b>' + (isAdminInChannel ? 'Ready to test users' : 'May fail until controllerBot is admin') + '</b>',
        (channel.invite_link ? '✅' : '⚠️') + ' Saved invite link: <b>' + inviteState + '</b>',
        '🔒 Channel requirement: <b>' + (channel.is_active ? 'Active' : 'Disabled') + '</b>',
        '📨 Join-request mode: <b>' + (channel.request_mode ? 'ON' : 'OFF') + '</b>',
        '',
        isAdminInChannel
          ? 'The controllerBot can access this channel. Membership checks should work when the controllerBot has the required channel permissions.'
          : 'Add the controllerBot as a channel administrator, then run this test again.',
      ].join('\n');
      return ctx.editMessageText(result, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Test Again', 'fs:ts:' + channel.id)],
          [Markup.button.callback('⬅️ Force-sub Settings', 'settings:forcesub')],
        ]),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const message = [
        '🧪 <b>Force-sub Channel Test</b>',
        '',
        '📢 <b>' + escapeHtml(channel.title) + '</b>',
        '🆔 <code>' + escapeHtml(channel.channel_id) + '</code>',
        '',
        '❌ Could not access or inspect this channel.',
        '',
        '<b>Telegram error:</b> ' + escapeHtml(detail.slice(0, 500)),
        '',
        'Check the channel ID and ensure the controllerBot is added to the channel as an administrator.',
      ].join('\n');
      return ctx.editMessageText(message, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Test Again', 'fs:ts:' + channel.id)], [Markup.button.callback('⬅️ Force-sub Settings', 'settings:forcesub')]]),
      });
    }
  });

  controllerBot.action('settings:forcesub:add', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await setAdminSession(ctx.from.id, 'force_sub_add', 'awaiting_channel');
    await ctx.answerCbQuery();
    return ctx.reply(
      '➕ <b>Add Force-Sub Channel</b>\n\n' +
      'Add the controllerBot as an administrator in the channel first.\n\n' +
      'Then send:\n<code>channel_id</code>\n\n' +
      'Optional request mode:\n<code>channel_id | request:true</code>\n<code>channel_id | request:false</code>\n\n' +
      'The controllerBot will automatically read the channel title and create the correct invite link.',
      { parse_mode: 'HTML' },
    );
  });

  controllerBot.action(/^(?:settings:forcesub:toggle-channel:|fs:tc:)(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const channels = await getAllForceSubChannels();
    const channel = channels.find(ch => ch.id === ctx.match[1]);
    if (!channel) return ctx.answerCbQuery('Channel not found.', { show_alert: true });
    await updateForceSubChannel(channel.id, { is_active: !channel.is_active });
    await ctx.answerCbQuery(channel.is_active ? 'Disabled.' : 'Enabled.');
    return showForceSubAdminMenu(ctx);
  });

  controllerBot.action(/^(?:settings:forcesub:request:|fs:rq:)(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const channels = await getAllForceSubChannels();
    const channel = channels.find(ch => ch.id === ctx.match[1]);
    if (!channel) return ctx.answerCbQuery('Channel not found.', { show_alert: true });

    const nextMode = !channel.request_mode;
    try {
      // Regenerate the invite so the link itself matches the selected join mode.
      const invite = await createForceSubInviteLink(controllerBot, channel.channel_id, nextMode);
      await updateForceSubChannel(channel.id, {
        request_mode: nextMode,
        invite_link: invite.inviteLink,
        title: invite.title,
      });
      await ctx.answerCbQuery(nextMode ? 'Request mode enabled.' : 'Request mode disabled.');
      return showForceSubAdminMenu(ctx);
    } catch (err: unknown) {
      return ctx.answerCbQuery(
        'Could not update invite. Check controllerBot admin permissions.',
        { show_alert: true },
      );
    }
  });

  controllerBot.action(/^(?:settings:forcesub:confirm-delete:|fs:cd:)(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const channels = await getAllForceSubChannels();
    const channel = channels.find(ch => ch.id === ctx.match[1]);
    if (!channel) return ctx.answerCbQuery('Channel not found.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '⚠️ <b>Delete force-sub channel?</b>\n\n📢 <b>' + escapeHtml(channel.title) + '</b>\n🆔 <code>' + escapeHtml(channel.channel_id) + '</code>\n\nThis removes it from the subscription requirements. This action cannot be undone.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🗑️ Yes, delete channel', 'fs:del:' + channel.id)],
        [Markup.button.callback('↩️ Cancel', 'settings:forcesub')],
      ]) },
    );
  });

  controllerBot.action(/^(?:settings:forcesub:delete:|fs:del:)(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    try {
      await deleteForceSubChannel(ctx.match[1]);
      await ctx.answerCbQuery('Channel deleted.');
      return showForceSubAdminMenu(ctx);
    } catch {
      return ctx.answerCbQuery('Could not delete channel.', { show_alert: true });
    }
  });

  controllerBot.action('settings:forcesub:toggle', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const current = await getSetting<boolean>('force_sub_enabled', false);
    await setSetting('force_sub_enabled', !current);
    await ctx.answerCbQuery(!current ? 'Force-sub enabled.' : 'Force-sub disabled.');
    return showAdminSettings(ctx);
  });

  controllerBot.action('settings:maintenance', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const enabled = await getSetting<boolean>('maintenance_mode', false);
    return ctx.editMessageText('🛠️ *Maintenance Mode*\n\nStatus: *' + (enabled ? 'ENABLED' : 'DISABLED') + '*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback(enabled ? '🟢 Turn Off' : '🔴 Turn On', 'settings:maintenance:toggle')],
        [Markup.button.callback('⬅️ Back', 'settings:main')],
      ]),
    });
  });

  controllerBot.action('settings:maintenance:toggle', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const current = await getSetting<boolean>('maintenance_mode', false);
    await setSetting('maintenance_mode', !current);
    await ctx.answerCbQuery(!current ? 'Maintenance mode enabled.' : 'Maintenance mode disabled.');
    return showAdminSettings(ctx);
  });

  controllerBot.action(/^analytics:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const hours = Math.min(Math.max(Number.parseInt(ctx.match[1], 10) || 24, 1), 168);
    await ctx.answerCbQuery();
    try {
      const stats = await getVideoDeliveryAnalytics(hours);
      const top = stats.topVideos.length ? stats.topVideos.map((item, index) => (index + 1) + '. <code>' + escapeHtml(item.code) + '</code> — ' + item.deliveries).join('\n') : 'No successful deliveries yet.';
      return ctx.editMessageText('📊 <b>Delivery Analytics</b>\n\n⏱ Window: <b>' + hours + 'h</b>\n👥 Unique users: <b>' + stats.uniqueUsers + '</b>\n🎬 Attempts: <b>' + stats.attempts + '</b>\n✅ Delivered: <b>' + stats.delivered + '</b>\n🔒 Force-sub blocks: <b>' + stats.forceSubBlocks + '</b>\n🚫 Limit blocks: <b>' + stats.limitBlocks + '</b>\n⚠️ Delivery failures: <b>' + stats.failures + '</b>\n\n🔥 <b>Top delivered videos</b>\n' + top, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Refresh', 'analytics:' + hours)], [Markup.button.callback('⬅️ Admin Center', 'settings:main')]]) });
    } catch { return ctx.answerCbQuery('Analytics unavailable.', { show_alert: true }); }
  });
  controllerBot.action('settings:stats', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const [userCount, videoCount, jobs] = await Promise.all([countUsers(), countVideos(), countJobs()]);
    return ctx.editMessageText('📊 *Statistics*\n\n👥 Users: *' + userCount + '*\n🎬 Videos: *' + videoCount + '*\n\n⚙️ Jobs\n• Queued: ' + jobs.queued + '\n• Processing: ' + jobs.processing + '\n• Completed: ' + jobs.completed + '\n• Failed: ' + jobs.failed + '\n• Total: ' + jobs.total, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Refresh', 'settings:stats')], [Markup.button.callback('⬅️ Back', 'settings:main')]]),
    });
  });

  controllerBot.action('settings:system', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const deleteTimer = await getSetting<number>('delete_timer_seconds', 0);
    const forceSub = await getSetting<boolean>('force_sub_enabled', false);
    const maintenance = await getSetting<boolean>('maintenance_mode', false);
    return ctx.editMessageText('🔧 *System Settings*\n\n🗑️ Delete timer: ' + formatTimer(deleteTimer) + '\n🔒 Force-sub: ' + (forceSub ? 'ON' : 'OFF') + '\n🛠️ Maintenance: ' + (maintenance ? 'ON' : 'OFF'), {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', 'settings:main')]]),
    });
  });

  controllerBot.action('settings:recovery', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const primary = Boolean(config.botToken);
    const backup = Boolean(config.backupBotToken);
    const active = getStoredActiveBotRole() === 'primary' ? 'PRIMARY' : 'BACKUP';
    return ctx.editMessageText(
      '🔄 *Bot Recovery*\n\n' +
      '🟢 Active: *' + active + '*\n' +
      'Primary token: *' + (primary ? 'configured' : 'missing') + '*\n' +
      'Backup token: *' + (backup ? 'configured' : 'missing') + '*\n\n' +
      'The backup controllerBot must be added to the same dump and force-sub channels with the required permissions.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🟢 Use Primary', 'settings:recovery:primary')],
          [Markup.button.callback('🟢 Use Backup', 'settings:recovery:backup')],
          [Markup.button.callback('⬅️ Back', 'settings:main')],
        ]),
      }
    );
  });

  controllerBot.action(/^settings:recovery:(primary|backup)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const role = ctx.match[1] as 'primary' | 'backup';
    if (!tokenForRole(role)) return ctx.answerCbQuery(`${role === 'primary' ? 'Primary' : 'Backup'} token is not configured.`);
    await ctx.answerCbQuery('Switching controllerBot...');
    stopBotPolling();
    controllerBotInstance = null;
    deliveryBotInstance = null;
    setActiveBotRole(role);
    setActiveBotRole(role);
    const started = await startBotPolling();
    if (!started) {
      return ctx.reply('❌ Could not start the selected controllerBot. Check its token and Telegram channel permissions.');
    }
    return showAdminSettings(ctx);
  });

  controllerBot.action('settings:close', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return ctx.deleteMessage().catch(() => undefined);
  });
  deliveryBot?.action('downloadall:confirm', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    const messageText = ctx.callbackQuery && 'message' in ctx.callbackQuery && !!ctx.callbackQuery.message && 'text' in ctx.callbackQuery.message
      ? ctx.callbackQuery.message.text
      : '';
    const match = messageText.match(/Search Results for:\s*([^\n]+)/i);
    if (!match) {
      await ctx.answerCbQuery('Search query not found. Please search again.', { show_alert: true });
      return;
    }
    const query = match[1].trim();
    const totalMatch = messageText.match(/Found:\s*(\d+)/i);
    const total = totalMatch ? Number(totalMatch[1]) : 0;
    await ctx.answerCbQuery();
    return ctx.editMessageText(
      '⬇️ <b>Confirm Download All</b>\n\n🔎 Search: <code>' + escapeHtml(query) + '</code>\n📚 Matching videos: <b>' + total + '</b>\n\nThis sends matching videos to this chat one by one. Each video counts toward your daily allowance, and large searches may take time. Continue?',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, Download All', 'downloadall:run')],
          [Markup.button.callback('❌ Cancel', 'downloadall:cancel')],
        ]),
      },
    );
  });

  deliveryBot?.action('downloadall:run', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    const messageText = ctx.callbackQuery && 'message' in ctx.callbackQuery && !!ctx.callbackQuery.message && 'text' in ctx.callbackQuery.message
      ? ctx.callbackQuery.message.text
      : '';
    const match = messageText.match(/Search:\s*([^\n]+)/i);
    if (!match) {
      await ctx.answerCbQuery('Search query not found. Please search again.', { show_alert: true });
      return;
    }
    const query = match[1].trim();
    await ctx.answerCbQuery('Starting bulk delivery…');
    await ctx.editMessageText(
      '⏳ <b>Download All started</b>\n\n🔎 Search: <code>' + escapeHtml(query) + '</code>\nYour matching videos will be sent one by one. Keep this chat open.',
      { parse_mode: 'HTML' },
    );
    launchDownloadAllSearchResults(deliveryBot!, ctx, query);
    return;
  });

  deliveryBot?.action('downloadall:cancel', async (ctx) => {
    await ctx.answerCbQuery('Canceled.');
    return ctx.editMessageText(
      '❌ <b>Download All canceled.</b>\n\nUse Search Catalog to run another search.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🔎 Search Catalog', 'menu:search')], [Markup.button.callback('🏠 Home', 'menu:home')]]) },
    );
  });

  // Multipart collection delivery. The search result button uses this callback.
  deliveryBot?.action(/^downloadparts:([0-9a-f-]+)$/i, async (ctx) => {
    await ctx.answerCbQuery('Preparing all parts…');
    return deliverMediaPartGroup(deliveryBot!, ctx, ctx.match[1]);
  });

  // 8. Video download callback query
  deliveryBot?.action(/^download:(.+)$/, async (ctx) => {
    const identifier = ctx.match[1];
    await ctx.answerCbQuery('Fetching video...');
    return deliverVideoToUser(deliveryBot!, ctx, identifier);
  });

  controllerBot.action('premium:store', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return sendPremiumStore(ctx);
  });

  deliveryBot?.action(/^premium:buy:(\d+)$/, async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return sendPremiumInvoice(ctx, Number(ctx.match[1]));
  });

  deliveryBot?.action('user:promo', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const text = '🎟️ <b>Redeem Promo</b>\n\nUse <code>/promo YOUR_CODE</code> to redeem a promo code.';
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('⬅️ My Dashboard', 'user:plan')]]);
    try {
      return await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard });
    } catch (err) {
      if (err instanceof Error && /message is not modified/i.test(err.message)) return;
      return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
    }
  });

  deliveryBot?.action('user:leaderboard', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return sendReferralLeaderboard(ctx);
  });

  deliveryBot?.action('user:plan', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return sendUserPlan(ctx);
  });

  deliveryBot?.action('user:referral', async (ctx) => {
    if (!ctx.from) return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    return sendReferralInfo(deliveryBot!, ctx);
  });

  // Admin video management callbacks
  controllerBot.action(/^admin:vid:edit:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    return showAdminVideoEditMenu(ctx, ctx.match[1]);
  });

  controllerBot.action(/^admin:vid:refresh:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const videoId = ctx.match[1];
    const video = await getVideoById(videoId);
    if (!video) return ctx.answerCbQuery('Video not found.', { show_alert: true });

    await ctx.answerCbQuery('Refreshing metadata...');
    try {
      const metadata = await javtifulProvider.getMetadata(video.code);
      const updated = await updateVideoMetadata(video.id, {
        title: metadata.title,
        description: metadata.description,
        duration: metadata.duration,
        date: metadata.date,
        actresses: metadata.actresses,
        studio: metadata.studio,
        genres: metadata.genres,
      });

      await showAdminVideoEditMenu(ctx, updated.id);
      return ctx.reply(
        `✅ Metadata refreshed for <code>${escapeHtml(updated.code)}</code>.\nThe record now uses fresh Javtiful data.`,
        { parse_mode: 'HTML' },
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return ctx.reply(
        `❌ Could not refresh <code>${escapeHtml(video.code)}</code>.\n${escapeHtml(message)}`,
        { parse_mode: 'HTML' },
      );
    }
  });

  controllerBot.action(/^admin:vid:toggle_status:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const videoId = ctx.match[1];
    const video = await getVideoById(videoId);
    if (!video) return ctx.answerCbQuery('Video not found.');
    const nextStatus = video.status === 'available' ? 'disabled' : 'available';
    await updateVideoStatus(videoId, nextStatus);
    await ctx.answerCbQuery(`Status set to ${nextStatus}.`);
    return showAdminVideoEditMenu(ctx, videoId);
  });

  controllerBot.action(/^admin:vid:set:(title|actresses|studio|duration):(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const field = ctx.match[1];
    const videoId = ctx.match[2];
    const video = await getVideoById(videoId);
    if (!video) return ctx.reply('Video not found.');

    await setAdminSession(ctx.from!.id, 'edit_video', field, { videoId: video.id, code: video.code });

    let prompt = '';
    if (field === 'title') {
      prompt = `📝 <b>Send the new title for</b> <code>${escapeHtml(video.code)}</code>:\n\n<i>(Send /cancel to abort)</i>`;
    } else if (field === 'actresses') {
      prompt = `💃 <b>Send actress name(s) separated by commas</b> for <code>${escapeHtml(video.code)}</code>:\n<i>Example: Meguri, Ootsuki Hibiki</i>\n\n<i>(Send /cancel to abort)</i>`;
    } else if (field === 'studio') {
      prompt = `🏢 <b>Send the studio/maker name for</b> <code>${escapeHtml(video.code)}</code>:\n\n<i>(Send /cancel to abort)</i>`;
    } else if (field === 'duration') {
      prompt = `⏱ <b>Send video duration</b> (e.g. <code>02:15:30</code>) for <code>${escapeHtml(video.code)}</code>:\n\n<i>(Send /cancel to abort)</i>`;
    }

    return ctx.reply(prompt, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back to Menu', `admin:vid:edit:${videoId}`)]]),
    });
  });

  controllerBot.action(/^admin:vid:del_confirm:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery();
    const videoId = ctx.match[1];
    const video = await getVideoById(videoId);
    if (!video) return ctx.reply('Video not found.');

    const prompt = [
      `⚠️ <b>Delete Video Confirmation</b>`,
      ``,
      `Are you sure you want to delete this video?`,
      `🏷️ <b>Code:</b> <code>${escapeHtml(video.code)}</code>`,
      `📌 <b>Title:</b> <i>${escapeHtml(video.title)}</i>`,
      ``,
      `🚨 <i>This will permanently remove it from catalog and search!</i>`,
    ].join('\n');

    return ctx.editMessageText(prompt, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔴 Yes, Delete Video', `admin:vid:del_exec:${video.id}`)],
        [Markup.button.callback('⬅️ Cancel', `admin:vid:edit:${video.id}`)],
      ]),
    }).catch(() => {
      return ctx.reply(prompt, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔴 Yes, Delete Video', `admin:vid:del_exec:${video.id}`)],
          [Markup.button.callback('⬅️ Cancel', `admin:vid:edit:${video.id}`)],
        ]),
      });
    });
  });

  controllerBot.action(/^admin:vid:del_exec:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    const videoId = ctx.match[1];
    const video = await getVideoById(videoId);
    const code = video?.code || videoId;

    try {
      await deleteVideo(videoId);
      await ctx.answerCbQuery('Deleted.');
      return ctx.editMessageText(`🗑️ <b>Deleted:</b> Video <code>${escapeHtml(code)}</code> has been deleted from catalog.`, {
        parse_mode: 'HTML',
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return ctx.reply(`❌ Delete failed: ${errMsg}`);
    }
  });

  controllerBot.action('admin:vid:cancel', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery('Unauthorized.');
    await ctx.answerCbQuery('Closed.');
    return ctx.deleteMessage().catch(() => undefined);
  });

  // Recheck membership and resume the search that was blocked by force-sub.
  deliveryBot?.action(/^check_sub:search:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('Checking membership…');
    if (!ctx.from) return;
    try {
      const forceSub = await checkUserForceSub(deliveryBot!, ctx.from.id);
      if (forceSub.passed) {
        let query = ctx.match[1];
        try { query = decodeURIComponent(query); } catch { /* keep original query */ }
        return handleSearchQuery(ctx, query, 0);
      }
      const rows: any[] = forceSub.missingChannels.map(ch => [
        Markup.button.url(
          ch.request_mode ? '📨 Request to Join ' + ch.title : 'Join ' + ch.title,
          ch.invite_link || 'https://t.me/' + ch.channel_id.replace('@', ''),
        ),
      ]);
      rows.push([Markup.button.callback('🔄 Check Again', 'check_sub:search:' + ctx.match[1])]);
      return ctx.reply('⚠️ You still need to join the required channel(s).', { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
    } catch (err) {
      console.error('[ForceSub] Search membership recheck failed:', err);
      return ctx.reply('⚠️ Membership verification is temporarily unavailable. Please try again.');
    }
  });

  // 9. Force-sub membership recheck
  deliveryBot?.action('check_sub', async (ctx) => {
    await ctx.answerCbQuery('Checking membership...');
    if (!ctx.from) return;

    const forceSub = await checkUserForceSub(deliveryBot!, ctx.from.id);
    if (forceSub.passed) {
      return ctx.reply('✅ Membership verified. You can now search for videos.');
    }

    const buttons: any[] = forceSub.missingChannels.map(ch =>
      Markup.button.url(
        ch.request_mode ? `📨 Request to Join ${ch.title}` : `Join ${ch.title}`,
        ch.invite_link || `https://t.me/${ch.channel_id.replace('@', '')}`
      )
    );
    buttons.push(Markup.button.callback('🔄 Check Again', 'check_sub'));

    return ctx.reply(
      '⚠️ You still need to join the required channel(s).',
      Markup.inlineKeyboard(buttons.map(b => [b]))
    );
  });

  // 10. Pagination callback query for search results
  deliveryBot?.action(/^search:(.+):(\d+)$/, async (ctx) => {
    const query = ctx.match[1];
    const page = parseInt(ctx.match[2], 10) || 0;
    await ctx.answerCbQuery();

    await handleSearchQuery(ctx, query, page);
  });

  // 11. Private screenshot channel + video dump channel listeners.
  // Telegram albums arrive as separate channel_post updates. Buffer each media group
  // briefly so every photo can inherit the album's video code if its own caption is
  // missing or formatted in a way the code extractor doesn't recognize.
  const missingCodePostsInFlight = new Set<string>();

  const screenshotAlbums = new Map<string, {
    chatId: string;
    code: string | null;
    photos: Array<{ messageId: number; fileId: string; width: number; height: number }>;
    timer: ReturnType<typeof setTimeout>;
  }>();

  async function saveScreenshotAlbum(key: string): Promise<void> {
    const album = screenshotAlbums.get(key);
    if (!album) return;
    screenshotAlbums.delete(key);
    if (!album.code) {
      console.warn(`[Screenshot] Ignored album ${key}: no recognizable video code in any caption.`);
      return;
    }
    try {
      const { saveScreenshotImage } = await import('../services/screenshotImages.ts');
      for (const photo of album.photos) {
        await saveScreenshotImage({
          code: album.code,
          normalizedCode: normalizeCode(album.code) || album.code,
          channelId: album.chatId,
          messageId: photo.messageId,
          fileId: photo.fileId,
          width: photo.width,
          height: photo.height,
        });
        console.log(`[Screenshot] Indexed image #${photo.messageId} for ${album.code}.`);
      }
    } catch (err) {
      console.error(`[Screenshot] Failed to index album ${key}:`, err instanceof Error ? err.message : String(err));
    }
  }

  // Webhook mode subscribes to channel_post updates below; polling receives them automatically.
  controllerBot.on('channel_post', async (ctx) => {
    const post = ctx.channelPost;
    const chatId = String(ctx.chat.id).trim();
    const configuredMissingCodeChatId = String(await getSetting<string>('missing_code_channel', '')).trim();

    if (configuredMissingCodeChatId && chatId === configuredMissingCodeChatId) {
      if (!('photo' in post) || !post.photo?.length) {
        console.warn('[MissingCodeChannel] Ignored post #' + post.message_id + ': only photo posts are supported.');
        return;
      }

      const caption = String(('caption' in post ? post.caption : '') || '').trim();
      const normalizedCode = normalizeCode(caption);
      const codes = extractCodes(caption);
      if (!normalizedCode || caption.toUpperCase() !== normalizedCode || codes.length !== 1 || codes[0] !== normalizedCode) {
        console.warn('[MissingCodeChannel] Ignored post #' + post.message_id + ': caption must contain only one exact video code.');
        return;
      }

      const sourceKey = chatId + ':' + post.message_id;
      const inFlight = missingCodePostsInFlight;
      if (inFlight.has(normalizedCode)) return;
      inFlight.add(normalizedCode);
      try {
        const processedValue = await getSetting<string[]>('missing_code_channel_processed_posts', []);
        const processed = Array.isArray(processedValue) ? processedValue : [];
        if (processed.includes(sourceKey)) return;

        let video = await getVideoByCode(normalizedCode);
        // The missed-code row can become visible just before the indexer persists its failed video placeholder.
        // Retry briefly so an admin can post a thumbnail as soon as the code appears in the Missing list.
        for (let attempt = 1; !video && attempt <= 4; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          video = await getVideoByCode(normalizedCode);
        }
        if (!video) {
          throw new Error('No existing catalog record was found for ' + normalizedCode + '. The post was not indexed.');
        }
        if (!video.dump_chat_id || !Number.isSafeInteger(Number(video.video_message_id)) || Number(video.video_message_id) <= 0) {
          throw new Error('The catalog record has no valid original dump-channel video message. The thumbnail was not linked.');
        }

        if (video.thumbnail_file_id) {
          await removeMissedCode(normalizedCode).catch((removeErr) => {
            console.warn('[MissingCodeChannel] Existing thumbnail found, but missed-code cleanup failed for ' + normalizedCode + ':', removeErr);
          });
          await setSetting('missing_code_channel_processed_posts', [...processed, sourceKey].slice(-5000));
          console.log('[MissingCodeChannel] Skipped ' + normalizedCode + ': a thumbnail is already attached.');
          return;
        }

        const sourcePhoto = post.photo[post.photo.length - 1];
        const stored = await controllerBot.telegram.sendPhoto(config.dumpChatId, sourcePhoto.file_id, {
          caption: '[THUMBNAIL] ' + normalizedCode,
        });
        const storedPhoto = stored.photo?.[stored.photo.length - 1];
        if (!storedPhoto?.file_id) {
          throw new Error('Telegram did not return the stored thumbnail file_id.');
        }

        await updateVideoThumbnailByCode(normalizedCode, storedPhoto.file_id, stored.message_id);
        try {
          await removeMissedCode(normalizedCode);
        } catch (removeErr) {
          console.warn('[MissingCodeChannel] Thumbnail linked, but missed-code cleanup failed for ' + normalizedCode + ':', removeErr);
        }
        await setSetting('missing_code_channel_processed_posts', [...processed, sourceKey].slice(-5000));
        console.log('[MissingCodeChannel] Indexed thumbnail for ' + normalizedCode + ' from post #' + post.message_id + '.');
      } catch (err) {
        console.error('[MissingCodeChannel] Failed post #' + post.message_id + ':', err instanceof Error ? err.message : String(err));
      } finally {
        inFlight.delete(normalizedCode);
      }
      return;
    }

    const configuredScreenshotChatId = String(config.screenshotChatId || '').trim();

    if (configuredScreenshotChatId && chatId === configuredScreenshotChatId) {
      if (!('photo' in post) || !post.photo?.length) return;
      const caption = String(('caption' in post ? post.caption : '') || '').trim();
      const codes = extractCodes(caption);
      const photo = post.photo[post.photo.length - 1];
      const mediaGroupId = 'media_group_id' in post ? post.media_group_id : undefined;

      if (mediaGroupId) {
        const key = `${chatId}:${mediaGroupId}`;
        let album = screenshotAlbums.get(key);
        if (!album) {
          const timer = setTimeout(() => { void saveScreenshotAlbum(key); }, 2000);
          album = { chatId, code: null, photos: [], timer };
          screenshotAlbums.set(key, album);
        } else {
          clearTimeout(album.timer);
          album.timer = setTimeout(() => { void saveScreenshotAlbum(key); }, 2000);
        }
        if (codes.length === 1) album.code = codes[0];
        else if (codes.length > 1) console.warn(`[Screenshot] Album ${key} has a caption with multiple video codes; using a valid code from another album caption if available.`);
        album.photos.push({
          messageId: post.message_id,
          fileId: photo.file_id,
          width: photo.width,
          height: photo.height,
        });
        return;
      }

      if (codes.length !== 1) {
        console.warn(`[Screenshot] Ignored photo #${post.message_id}: caption must contain exactly one video code.`);
        return;
      }

      try {
        const { saveScreenshotImage } = await import('../services/screenshotImages.ts');
        await saveScreenshotImage({
          code: codes[0],
          normalizedCode: normalizeCode(codes[0]) || codes[0],
          channelId: chatId,
          messageId: post.message_id,
          fileId: photo.file_id,
          width: photo.width,
          height: photo.height,
        });
        console.log(`[Screenshot] Indexed image #${post.message_id} for ${codes[0]}.`);
      } catch (err) {
        console.error(`[Screenshot] Failed to index photo #${post.message_id}:`, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const configuredDumpChatId = String(config.dumpChatId || '').trim();
    if (configuredDumpChatId && chatId !== configuredDumpChatId) {
      return;
    }

    const hasMedia = 'video' in post || 'document' in post || 'animation' in post;
    if (!hasMedia) return;

    const caption = String(('caption' in post ? post.caption : ('text' in post ? post.text : '')) || '');
    if (!caption.trim()) {
      console.warn(`[DumpPost] Ignored media message #${post.message_id} in ${chatId}: caption is empty, so no video code can be detected.`);
      return;
    }

    const codes = extractCodes(caption);
    if (codes.length === 0) {
      console.warn(`[DumpPost] Ignored media message #${post.message_id} in ${chatId}: no video code found in caption.`);
      return;
    }

    const messageId = post.message_id;
    for (const primaryCode of codes) {
      console.log(`[DumpPost] Detected media message #${messageId} in ${chatId} with code ${primaryCode}`);

      try {
        const result = await createIndexJob({
          code: primaryCode,
          dumpChatId: chatId,
          videoMessageId: messageId,
        });

        if (result.created) {
          console.log(`[DumpPost] Successfully queued index job #${result.job.id} for ${primaryCode}`);
        } else {
          console.log(`[DumpPost] Skipped duplicate media: ${result.reason}`);
        }
      } catch (err) {
        console.error(`[DumpPost] Failed to queue message #${messageId} (${primaryCode}):`, err instanceof Error ? err.message : String(err));
      }
    }
  });

  // 12. Admin session handler for incoming text/video
  controllerBot.on('message', async (ctx, next) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return next();
    }

    const session = await getAdminSession(ctx.from.id);
    if (!session) {
      return next();
    }

    if (session.action === 'delivery_bot_token' && session.step === 'awaiting_token') {
      if (!('text' in ctx.message)) {
        return ctx.reply('Please send the delivery bot token as text, or /cancel.');
      }
      const token = ctx.message.text.trim();
      if (/^\/cancel(?:@\w+)?$/i.test(token)) {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Delivery bot setup cancelled.');
      }
      // Delete the incoming token immediately so it is not left visible in chat history.
      await ctx.deleteMessage().catch(() => undefined);
      try {
        const candidate = new Telegraf(token);
        const candidateInfo = await candidate.telegram.getMe();
        const controllerIds = new Set<number>();
        if (config.botToken) controllerIds.add((await new Telegraf(config.botToken).telegram.getMe()).id);
        if (config.backupBotToken) controllerIds.add((await new Telegraf(config.backupBotToken).telegram.getMe()).id);
        if (controllerIds.has(candidateInfo.id)) {
          return ctx.reply('❌ The delivery bot must be different from both controller bot roles. Send another token or /cancel.');
        }
        await addDeliveryBot({
          id: String(candidateInfo.id),
          name: candidateInfo.first_name || candidateInfo.username || 'Delivery Bot',
          username: candidateInfo.username || '',
          token,
        });
        await clearAdminSession(ctx.from.id);
        const activeId = await getActiveDeliveryBotId();
        const selected = activeId === String(candidateInfo.id);
        await ctx.reply(
          '✅ <b>Delivery bot added.</b>\n🤖 @' + escapeHtml(candidateInfo.username || 'bot') +
          (selected ? '\n\nThis is the first bot and is now selected. Restarting runtime…' : '\n\nChoose it from Delivery Bot Manager when you want to use it.'),
          { parse_mode: 'HTML' },
        );
        if (selected) setTimeout(() => { void restartDeliveryRuntime(); }, 500);
      } catch (err) {
        console.warn('[DeliveryBot] Rejected invalid delivery token:', err instanceof Error ? err.message : String(err));
        return ctx.reply('❌ Telegram rejected that token or the controller credentials could not be verified. The existing delivery bot was not changed. Send a valid token or /cancel.');
      }
      return;
    }

    if (session.action === 'missed_thumbnail') {
      const code = String(session.payload?.code || '');
      if ('text' in ctx.message && /^\/cancel(?:@\w+)?$/i.test(ctx.message.text.trim())) {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Thumbnail update cancelled.');
      }

      try {
        let sent: any;
        if ('photo' in ctx.message && ctx.message.photo.length) {
          const photo = ctx.message.photo[ctx.message.photo.length - 1];
          sent = await controllerBot.telegram.sendPhoto(config.dumpChatId, photo.file_id, {
            caption: `[THUMBNAIL] ${code}`,
          });
        } else if ('text' in ctx.message) {
          const url = ctx.message.text.trim();
          let parsed: URL;
          try { parsed = new URL(url); } catch { return ctx.reply('Send a photo or a valid HTTP(S) image URL, or /cancel.'); }
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            return ctx.reply('Only HTTP(S) image URLs are supported. Send a photo or URL, or /cancel.');
          }
          sent = await controllerBot.telegram.sendPhoto(config.dumpChatId, url, {
            caption: `[THUMBNAIL] ${code}`,
          });
        } else {
          return ctx.reply('Please send a photo (not as a document) or an HTTP(S) image URL, or /cancel.');
        }

        const photo = sent.photo?.[sent.photo.length - 1];
        if (!photo?.file_id) throw new Error('Telegram did not return a thumbnail file_id.');
        await updateVideoThumbnailByCode(code, photo.file_id, sent.message_id);
        await removeMissedCode(code).catch((removeErr) => {
          console.warn(`[MissedCodes] Could not clear ${code} after thumbnail registration:`, removeErr);
        });
        await clearAdminSession(ctx.from.id);
        return ctx.reply(
          `✅ Thumbnail saved for <code>${escapeHtml(code)}</code>.\n🎬 The existing dump-channel video is now published and searchable in the catalog.`,
          { parse_mode: 'HTML' },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[MissedCodes] Thumbnail update failed for ${code}:`, message);
        return ctx.reply(`❌ Could not save thumbnail: ${escapeHtml(message)}\nYou can retry by tapping Thumbnail again, or /cancel.`, { parse_mode: 'HTML' });
      }
    }

    if (session.action === 'missing_code_channel' && session.step === 'awaiting_channel') {
      if ('text' in ctx.message && /^\/cancel(?:@\w+)?$/i.test(ctx.message.text.trim())) {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Missing Code Channel setup cancelled.');
      }
      let channelId = '';
      if ('text' in ctx.message && /^-?\d+$/.test(ctx.message.text.trim())) {
        channelId = ctx.message.text.trim();
      } else if ('forward_origin' in ctx.message && ctx.message.forward_origin?.type === 'channel') {
        channelId = String(ctx.message.forward_origin.chat.id);
      }
      if (!channelId) {
        return ctx.reply('❌ Send a numeric channel ID or forward a post from the channel. Send /cancel to stop.', { parse_mode: 'HTML' });
      }
      try {
        return await saveMissingCodeChannel(ctx, channelId);
      } catch (err) {
        return ctx.reply('❌ Could not save channel: ' + escapeHtml(err instanceof Error ? err.message : String(err)) + '\n\nCheck the channel ID and make sure the controller bot is an administrator. Try again or /cancel.', { parse_mode: 'HTML' });
      }
    }

    if (session.action === 'notification_channel') {
      if ('text' in ctx.message && ctx.message.text.trim() === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('❌ Notification setup cancelled.');
      }
      const type = session.payload?.type === 'notfound' ? 'notfound' : 'join';
      let channelId = '';
      if ('text' in ctx.message && /^-?\d+$/.test(ctx.message.text.trim())) {
        channelId = ctx.message.text.trim();
      } else if ('forward_origin' in ctx.message && ctx.message.forward_origin?.type === 'channel') {
        channelId = String(ctx.message.forward_origin.chat.id);
      }
      if (!channelId) {
        return ctx.reply('❌ I could not identify a channel. Send a numeric channel ID (for example <code>-1001234567890</code>) or forward a channel post. Send /cancel to stop.', { parse_mode: 'HTML' });
      }
      return configureNotificationChannel(ctx, type, channelId);
    }

    if (session.action === 'historical_source_add' && session.step === 'awaiting_channel') {
      if ('text' in ctx.message && ctx.message.text.trim() === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Historical source setup cancelled.');
      }
      const origin = 'forward_origin' in ctx.message ? ctx.message.forward_origin : undefined;
      if (!origin || origin.type !== 'channel') {
        return ctx.reply(
          '❌ Please forward a post directly from the source channel (not a copied message). The forwarded post must show its original channel.\n\nSend /cancel to stop.',
          { parse_mode: 'HTML' },
        );
      }
      if (session.payload?.sourceId && String(session.payload.sourceId) !== String(origin.chat.id)) {
        return ctx.reply('❌ This post is from a different channel. Please forward a post from the selected source channel.');
      }
      try {
        const result = await enqueueForwardedHistoricalSource({
          sourceChatId: String(origin.chat.id),
          sourceUsername: ('username' in origin.chat ? origin.chat.username : null) || null,
          title: (('title' in origin.chat ? origin.chat.title : null) || ('username' in origin.chat ? origin.chat.username : null) || String(origin.chat.id)),
          latestMessageId: origin.message_id,
          requestedBy: ctx.from.id,
        });
        await clearAdminSession(ctx.from.id);
        const label = escapeHtml(result.source.title || result.source.source_username || result.source.source_chat_id);
        await ctx.reply(
          (result.alreadyQueued ? 'ℹ️ This channel already has an active job.' : '✅ Bot API historical forwarding job queued.') +
          '\n\n📡 Source: <b>' + label + '</b>\n🆔 Job: <code>#' + result.jobId + '</code>\n📍 Starting message: <code>' + origin.message_id + '</code>\n📦 Destination: <b>Existing dump channel</b>\n\nThe worker will scan available message IDs from oldest to the forwarded post and preserve the original post order.',
          { parse_mode: 'HTML' },
        );
        return showHistoricalIndexer(ctx, false);
      } catch (error) {
        return ctx.reply('❌ Could not queue forwarded source: ' + escapeHtml(error instanceof Error ? error.message : String(error)) + '\n\nCheck that the bot can access both channels, then try again or send /cancel.', { parse_mode: 'HTML' });
      }
    }

    if (session.action === 'promo_create' && 'text' in ctx.message) {
      const input = ctx.message.text.trim();
      if (input === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Promo creation cancelled.');
      }
      const payload = session.payload || {};
      if (session.step === 'awaiting_code') {
        const code = input.toUpperCase();
        if (code !== 'AUTO' && !/^[A-Z0-9_-]{3,64}$/.test(code)) {
          return ctx.reply('❌ Enter 3–64 letters, numbers, hyphens, or underscores, or send AUTO.');
        }
        await setAdminSession(ctx.from.id, 'promo_create', 'awaiting_reward', { code });
        return ctx.reply('➕ <b>Create Promo — Step 2 of 5</b>\n\nChoose the reward:', {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('💎 Premium', 'promos:wizard:reward:premium')],
            [Markup.button.callback('⚡ Semi Premium', 'promos:wizard:reward:semi_premium')],
            [Markup.button.callback('∞ Unlimited Access', 'promos:wizard:reward:unlimited')],
            [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')],
          ]),
        });
      }
      if (session.step === 'awaiting_days') {
        const days = Number(input);
        if (!/^\d+$/.test(input) || !Number.isInteger(days) || days < 1 || days > 3650) {
          return ctx.reply('❌ Send a whole number from 1 to 3650 days, or /cancel.');
        }
        await setAdminSession(ctx.from.id, 'promo_create', 'awaiting_uses', { ...payload, days });
        return ctx.reply('➕ <b>Create Promo — Step 4 of 5</b>\n\nHow many times can this code be redeemed in total? Send a positive number, or <code>-</code> for unlimited uses.', {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('♾️ Unlimited Uses', 'promos:wizard:uses:unlimited')], [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]),
        });
      }
      if (session.step === 'awaiting_uses') {
        const maxUses = input === '-' ? null : Number(input);
        if (maxUses !== null && (!/^\d+$/.test(input) || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000000)) {
          return ctx.reply('❌ Send a number from 1 to 1000000, or - for unlimited uses.');
        }
        await setAdminSession(ctx.from.id, 'promo_create', 'awaiting_expiry', { ...payload, maxUses });
        return ctx.reply('➕ <b>Create Promo — Step 5 of 5</b>\n\nEnter an expiry date/time in ISO format (for example <code>2026-12-31T23:59:59Z</code>), or send <code>-</code> for no expiry.', {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('♾️ No Expiry', 'promos:wizard:expiry:none')], [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]),
        });
      }
      if (session.step === 'awaiting_expiry') {
        let expiresAt: string | null = null;
        if (input !== '-') {
          const parsed = new Date(input);
          if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
            return ctx.reply('❌ Enter a valid future date/time in ISO format, or send - for no expiry.');
          }
          expiresAt = parsed.toISOString();
        }
        const updated: Record<string, any> = { ...payload, expiresAt };
        await setAdminSession(ctx.from.id, 'promo_create', 'awaiting_confirmation', updated);
        const rewardText = updated.reward === 'unlimited' ? 'Unlimited access' : updated.reward === 'premium' ? 'Premium' : 'Semi Premium';
        const codeText = updated.code === 'AUTO' ? 'Auto-generated on confirmation' : escapeHtml(String(updated.code));
        return ctx.reply(
          `🧾 <b>Review Promo</b>\n\n🎟️ Code: <code>${codeText}</code>\n🎁 Reward: <b>${rewardText}</b>\n📅 Duration: <b>${updated.days} day(s)</b>\n👥 Max uses: <b>${updated.maxUses ?? 'Unlimited'}</b>\n⏰ Expiry: <b>${expiresAt ? escapeHtml(new Date(expiresAt).toLocaleString()) : 'No expiry'}</b>\n\nConfirm to create this promo.`,
          { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm & Create', 'promos:wizard:confirm')], [Markup.button.callback('❌ Cancel', 'promos:wizard:cancel')]]) },
        );
      }
    }

    if (session.action === 'premium_package' && 'text' in ctx.message) {
      const input = ctx.message.text.trim();
      if (input === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Premium package edit cancelled.');
      }
      const parts = input.split(/\s+/);
      const days = Number(parts[0]);
      const stars = Number(parts[1]);
      const label = parts.slice(2).join(' ').trim();
      if (!Number.isInteger(days) || days < 1 || days > 3650 ||
          !Number.isSafeInteger(stars) || stars < 1 || stars > 1000000 ||
          !label || label.length > 32) {
        return ctx.reply('❌ Invalid values. Send: <code>DAYS STARS LABEL</code> (days 1–3650, Stars 1–1000000, label 1–32 characters) or /cancel.', { parse_mode: 'HTML' });
      }
      const previousDays = session.step === 'awaiting_edit' ? Number(session.payload?.previousDays) : undefined;
      try {
        await savePremiumPackage({ days, stars, label, active: true }, previousDays);
        await clearAdminSession(ctx.from.id);
        await ctx.reply(`✅ Premium package saved\n\n💎 ${escapeHtml(label)}\n📅 Duration: ${days} days\n⭐ Price: ${stars} Telegram Stars\n\nCustomers will see this package in /premium.`, { parse_mode: 'HTML' });
        return showPremiumPackageManager(ctx);
      } catch (err) {
        return ctx.reply('❌ ' + escapeHtml(err instanceof Error ? err.message : String(err)) + '\nPlease try again or /cancel.', { parse_mode: 'HTML' });
      }
    }

    if (session.action === 'quota' && 'text' in ctx.message) {
      const input = ctx.message.text.trim();
      if (input === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Quota edit cancelled.');
      }
      const value = Number(input);
      const plan = session.payload?.plan as 'free' | 'semi_premium' | undefined;
      if (!plan || !/^\d+$/.test(input) || !Number.isInteger(value) || value < 0 || value > 100000) {
        return ctx.reply('❌ Send a whole number from 0 to 100000, or /cancel.');
      }
      try {
        const q = await getDownloadQuotaSettings();
        await setDownloadQuotaSettings({ ...q, [plan]: value });
        const saved = await getDownloadQuotaSettings();
        if (saved[plan] !== value) throw new Error('The database did not return the new quota value.');
        await clearAdminSession(ctx.from.id);
        const label = plan === 'free' ? 'Free' : 'Semi Premium';
        await ctx.reply(`✅ ${label} quota saved: ${value}/day.`);
        return showQuotaPlanMenu(ctx);
      } catch (err) {
        console.error('[Quota] Custom value save failed:', err);
        return ctx.reply('❌ Could not save quota: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
      }
    }

    if (session.action === 'user_lookup' && 'text' in ctx.message) {
      const input = ctx.message.text.trim();
      if (input === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('User search cancelled.', { ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ User Management', 'admin:users')]]) });
      }
      if (!/^\d{1,20}$/.test(input) || !Number.isSafeInteger(Number(input))) {
        return ctx.reply('❌ Send a valid numeric Telegram user ID, or /cancel.');
      }
      const userId = Number(input);
      await clearAdminSession(ctx.from.id);
      try {
        return await showAdminUserProfile(ctx, userId);
      } catch (err) {
        return ctx.reply('❌ Could not load user profile: ' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
      }
    }

    // Step 0: Admin editing video metadata
    if (session.action === 'edit_video' && 'text' in ctx.message) {
      const text = ctx.message.text.trim();
      if (text === '/cancel') {
        await clearAdminSession(ctx.from.id);
        return ctx.reply('Edit cancelled.');
      }

      const videoId = String(session.payload.videoId);
      const code = String(session.payload.code || 'Video');

      try {
        if (session.step === 'title') {
          await updateVideoMetadata(videoId, { title: text });
          await clearAdminSession(ctx.from.id);
          return ctx.reply(
            `✅ Title updated for <code>${escapeHtml(code)}</code>:\n<i>${escapeHtml(text)}</i>`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('✏️ Edit Menu', `admin:vid:edit:${videoId}`)]]),
            }
          );
        } else if (session.step === 'actresses') {
          const actresses = text.split(/[,/]/).map(s => s.trim()).filter(Boolean);
          await updateVideoMetadata(videoId, { actresses });
          await clearAdminSession(ctx.from.id);
          return ctx.reply(
            `✅ Actresses updated for <code>${escapeHtml(code)}</code>:\n<b>${escapeHtml(actresses.join(', '))}</b>`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('✏️ Edit Menu', `admin:vid:edit:${videoId}`)]]),
            }
          );
        } else if (session.step === 'studio') {
          await updateVideoMetadata(videoId, { studio: text });
          await clearAdminSession(ctx.from.id);
          return ctx.reply(
            `✅ Studio updated for <code>${escapeHtml(code)}</code>:\n<b>${escapeHtml(text)}</b>`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('✏️ Edit Menu', `admin:vid:edit:${videoId}`)]]),
            }
          );
        } else if (session.step === 'duration') {
          await updateVideoMetadata(videoId, { duration: text });
          await clearAdminSession(ctx.from.id);
          return ctx.reply(
            `✅ Duration updated for <code>${escapeHtml(code)}</code>:\n<b>${escapeHtml(text)}</b>`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('✏️ Edit Menu', `admin:vid:edit:${videoId}`)]]),
            }
          );
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        try {
          await recordMissedCode(code, errMsg);
        } catch (saveErr) {
          console.error('[MissedCodes] Could not persist code:', saveErr);
        }
        await setAdminSession(ctx.from.id, 'post', 'awaiting_manual_title', { code });
        return ctx.reply(
          `⚠️ Could not fetch metadata for ${code}: ${errMsg}\n\n✍️ Send the post title manually, or use /cancel to stop.\nThis code has been added to /missedcodes.`
        );
      }
    }

    if (session.action === 'broadcast' && session.step === 'awaiting_message' && 'text' in ctx.message) {
      const message = ctx.message.text.trim();
      if (!message) return ctx.reply('Send a non-empty message or /cancel.');
      if (message.length > 3500) return ctx.reply('Message is too long for a safe preview. Please keep it under 3500 characters or /cancel.');
      await setAdminSession(ctx.from.id, 'broadcast', 'awaiting_confirmation', { message });
      return ctx.reply(
        '📣 BROADCAST PREVIEW\n\n' + message + '\n\n⚠️ This will be sent to all active users. Continue?',
        { ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Send Broadcast', 'settings:broadcast:send')],
          [Markup.button.callback('❌ Cancel', 'settings:broadcast:cancel')],
        ]) },
      );
    }

    if (session.action === 'force_sub_add' && session.step === 'awaiting_channel' && 'text' in ctx.message) {
      const parts = ctx.message.text.trim().split('|').map(v => v.trim());
      const channelId = parts[0];
      const requestMode = /^(true|yes|1)$/i.test((parts[1] || '').replace(/^request\s*:\s*/i, ''));
      if (!channelId) return ctx.reply('Format: channel_id | request:true|false');
      try {
        const invite = await createForceSubInviteLink(controllerBot, channelId, requestMode);
        const channel = await upsertForceSubChannel({
          channelId,
          title: invite.title,
          inviteLink: invite.inviteLink,
          requestMode,
          isActive: true,
        });
        await clearAdminSession(ctx.from.id);
        return ctx.reply(
          `✅ <b>Force-sub channel saved</b>\n\n📢 <b>${escapeHtml(channel.title)}</b>\n🆔 <code>${escapeHtml(channel.channel_id)}</code>\n🔗 <code>${escapeHtml(channel.invite_link || '')}</code>\n📨 Request mode: <b>${channel.request_mode ? 'ON' : 'OFF'}</b>\n\nYou can change request mode below.`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback(channel.request_mode ? '📨 Turn Request Mode OFF' : '📨 Turn Request Mode ON', `settings:forcesub:request:${channel.id}`)],
              [Markup.button.callback('⬅️ Force-sub Settings', 'settings:forcesub')],
            ]),
          },
        );
      } catch (err: unknown) {
        return ctx.reply('❌ Could not configure channel. Make sure the controllerBot is an administrator with permission to create invite links.\n\n' + escapeHtml(err instanceof Error ? err.message : String(err)), { parse_mode: 'HTML' });
      }
    }

    if (session.action !== 'post') {
      return next();
    }

    // Step 1: Admin entered code
    if (session.step === 'awaiting_code' && 'text' in ctx.message) {
      const code = normalizeCode(ctx.message.text);
      if (!code) {
        return ctx.reply('Invalid JAV code format. Please try again or use /cancel.');
      }

      await ctx.reply(`🔍 Fetching metadata from Javtiful for \`${code}\`...`, { parse_mode: 'Markdown' });

      try {
        const metadata = await javtifulProvider.getMetadata(code);
        await setAdminSession(ctx.from.id, 'post', 'awaiting_video', { code, metadata });

        const preview = [
          `✅ *Metadata Found:*`,
          `\n*Code:* \`${metadata.code}\``,
          `*Title:* ${metadata.title}`,
          `*Actresses:* ${metadata.actresses.join(', ') || 'N/A'}`,
          `*Duration:* ${metadata.duration || 'N/A'}`,
          `*Date:* ${metadata.date || 'N/A'}`,
          `\n📤 *Now please send or forward the video file:*`,
        ].join('\n');

        return ctx.replyWithMarkdown(preview);
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await setAdminSession(ctx.from.id, 'post', 'awaiting_manual_title', { code });
        return ctx.reply(
          `⚠️ Could not fetch metadata for ${code}: ${errMsg}\n\n✍️ Send the post title manually, or use /cancel to stop.`
        );
      }
    }

    // Manual fallback: admin provides a title when provider metadata is unavailable.
    if (session.step === 'awaiting_manual_title' && 'text' in ctx.message) {
      const title = ctx.message.text.trim();
      if (!title) return ctx.reply('Please send a non-empty post title, or /cancel.');
      const payload = { ...(session.payload || {}), metadata: {
        code: String(session.payload?.code || ''),
        title,
        actresses: [],
        duration: '',
        date: '',
        thumbnailUrl: '',
      } };
      await setAdminSession(ctx.from.id, 'post', 'awaiting_thumbnail_url', payload);
      return ctx.reply('🖼️ Now send the thumbnail image URL (http:// or https://), or type SKIP to continue without a thumbnail.\n\nUse /cancel to stop.');
    }

    // Manual fallback: collect and validate the thumbnail URL.
    if (session.step === 'awaiting_thumbnail_url' && 'text' in ctx.message) {
      const thumbnailUrl = ctx.message.text.trim();
      const payload = { ...(session.payload || {}) };
      if (!/^skip$/i.test(thumbnailUrl)) {
        try {
          const parsed = new URL(thumbnailUrl);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid protocol');
        } catch {
          return ctx.reply('That does not look like a valid HTTP(S) URL. Send the thumbnail URL, SKIP, or /cancel.');
        }
      }
      payload.metadata = { ...(payload.metadata || {}), thumbnailUrl: /^skip$/i.test(thumbnailUrl) ? '' : thumbnailUrl };
      await setAdminSession(ctx.from.id, 'post', 'awaiting_manual_video', payload);
      return ctx.reply('📤 Now send or forward the video file (video or document), or use /cancel.');
    }

    // Step 2: Admin sent video file (automatic metadata or manual fallback)
    if (session.step === 'awaiting_video' || session.step === 'awaiting_manual_video') {
      const msg = ctx.message;
      const isVideo = 'video' in msg || 'document' in msg;

      if (!isVideo) {
        return ctx.reply('Please send a video or document file, or type /cancel.');
      }

      const { code, metadata } = session.payload as { code: string; metadata: any };
      await ctx.reply('⏳ Uploading / Copying video to Telegram Dump Channel...');

      try {
        // Prefer Telegram's native server-side copy so the original media object,
        // cover artwork, duration, dimensions and streaming metadata remain intact.
        const videoCaption = `${code} - ${metadata.title}`;
        let dumpVideoMessageId: number;
        try {
          const copied = await ctx.telegram.copyMessage(config.dumpChatId, ctx.chat.id, msg.message_id, {
            caption: videoCaption,
          });
          dumpVideoMessageId = copied.message_id;
        } catch (copyError) {
          // sendVideo fallback is possible only for a video received in this update:
          // Bot API file_ids are bot-scoped, so never reuse a file_id saved by another bot.
          if (!('video' in msg) || !msg.video?.file_id) throw copyError;
          const sourceVideo = msg.video as any;
          const fallbackOptions: any = {
            caption: videoCaption,
            duration: sourceVideo.duration,
            width: sourceVideo.width,
            height: sourceVideo.height,
            supports_streaming: true,
          };
          // Newer Bot API video objects may expose a cover file. Keep it when present.
          if (sourceVideo.cover?.file_id) fallbackOptions.cover = sourceVideo.cover.file_id;
          const sent = await ctx.telegram.sendVideo(config.dumpChatId, sourceVideo.file_id, fallbackOptions);
          dumpVideoMessageId = sent.message_id;
          console.warn('[VideoIngest] copyMessage failed; sendVideo streaming fallback used:', copyError instanceof Error ? copyError.message : String(copyError));
        }

        // Optionally send thumbnail to dump channel
        let thumbRef = null;
        if (metadata.thumbnailUrl) {
          thumbRef = await storeThumbnailInDumpChannel(controllerBot, metadata.thumbnailUrl, code);
        }

        // Upsert into Supabase videos
        await upsertVideoFromProvider({
          code,
          dump_chat_id: config.dumpChatId,
          video_message_id: dumpVideoMessageId,
          metadata,
          thumbnail_message_id: thumbRef?.messageId,
          thumbnail_file_id: thumbRef?.fileId,
          status: 'available',
        });

        await removeMissedCode(code).catch((removeErr) => console.warn('[MissedCodes] Could not clear posted code:', removeErr));
        await clearAdminSession(ctx.from.id);

        return ctx.replyWithMarkdown(
          `🎉 *Success!* Video \`${code}\` has been published and linked to Dump Channel message \`#${dumpVideoMessageId}\`.`
        );
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return ctx.reply(`❌ Failed to post video: ${errMsg}`);
      }
    }

    return next();
  });

  // 13. Generic text search handler
  deliveryBot?.on('text', async (ctx) => {
    // Check force-sub for normal users
    if (ctx.from) {
      const forceSub = await checkUserForceSub(deliveryBot!, ctx.from.id);
      if (!forceSub.passed) {
        const buttons: any[] = forceSub.missingChannels.map(ch =>
          Markup.button.url(`Join ${ch.title}`, ch.invite_link || `https://t.me/${ch.channel_id.replace('@', '')}`)
        );
        buttons.push(Markup.button.callback('✅ Check Membership', 'check_sub'));
        return ctx.reply(
          '⚠️ You must join our channel(s) before searching:',
          Markup.inlineKeyboard(buttons.map(b => [b]))
        );
      }
    }

    await handleSearchQuery(ctx, ctx.message.text, 0);
  });


}

export function getActiveBotRole(): 'primary' | 'backup' {
  return getStoredActiveBotRole();
}


let cachedBotUsername: string | null = null;

export async function getBotUsername(): Promise<string | null> {
  if (cachedBotUsername) return cachedBotUsername;
  const bot = getDeliveryBot();
  if (!bot) return null;

  try {
    const me = await bot.telegram.getMe();
    cachedBotUsername = me.username || null;
    return cachedBotUsername;
  } catch {
    return null;
  }
}

export function getControllerBot(): Telegraf | null {
  return controllerBotInstance;
}

export function getDeliveryBot(): Telegraf | null {
  return deliveryBotInstance;
}

export async function restartDeliveryBotRuntime(): Promise<boolean> {
  return restartDeliveryRuntime();
}

async function startRuntimeHealthMonitor(): Promise<void> {} // Disabled complex health check for dual bots. Can be improved later.

function scheduleDeliveryBotRecovery(): void {
  if (deliveryRecoveryTimer || !configuredDeliveryToken || isWebhookActive) return;
  const delay = deliveryRecoveryDelayMs;
  deliveryRecoveryDelayMs = Math.min(deliveryRecoveryDelayMs * 2, 5 * 60_000);
  console.warn(`[TelegramBot] Delivery bot recovery scheduled in ${Math.round(delay / 1000)} seconds.`);
  deliveryRecoveryTimer = setTimeout(() => {
    deliveryRecoveryTimer = null;
    void startDeliveryBotWithRecovery();
  }, delay);
  deliveryRecoveryTimer.unref?.();
}

async function startDeliveryBotWithRecovery(): Promise<boolean> {
  if (isDeliveryBotActive) return true;
  if (deliveryStartInProgress || !configuredDeliveryToken || isWebhookActive) return false;
  deliveryStartInProgress = true;

  try {
    let bot = deliveryBotInstance;
    if (!bot) {
      bot = new Telegraf(configuredDeliveryToken);
      deliveryBotInstance = bot;
    }

    // Revalidate the saved token on every attempt and clear any stale webhook
    // before entering long polling.
    await bot.telegram.getMe();
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch({ dropPendingUpdates: false });

    isDeliveryBotActive = true;
    deliveryRecoveryDelayMs = 15_000;
    if (deliveryRecoveryTimer) {
      clearTimeout(deliveryRecoveryTimer);
      deliveryRecoveryTimer = null;
    }
    console.log('[TelegramBot] Delivery bot long polling started and verified.');
    return true;
  } catch (err) {
    console.error('[TelegramBot] Delivery bot startup failed; controller remains online:', err);
    const failedBot = deliveryBotInstance;
    let middleware: ReturnType<Telegraf['middleware']> | null = null;
    if (failedBot) {
      try { middleware = failedBot.middleware(); } catch {}
      try { failedBot.stop('Delivery bot startup failed; preparing retry'); } catch {}
    }

    // Recreate the Telegraf client but retain all handlers/middleware registered
    // by setupBots(), so recovery does not register duplicate controller handlers.
    const replacement = new Telegraf(configuredDeliveryToken);
    if (middleware) replacement.use(middleware);
    deliveryBotInstance = replacement;
    isDeliveryBotActive = false;
    scheduleDeliveryBotRecovery();
    return false;
  } finally {
    deliveryStartInProgress = false;
  }
}

export async function startBotWebhook(app: Express): Promise<boolean> {
  if (!config.webhookUrl || !config.webhookSecret) {
    console.error('[TelegramBot] Webhook mode requires both WEBHOOK_URL and WEBHOOK_SECRET.');
    return false;
  }

  if (controllerBotInstance || deliveryBotInstance || isPollingActive || isWebhookActive) {
    stopBotPolling();
  }

  webhookApp = app;
  const preferredRole = getStoredActiveBotRole();
  const selectedRole = availableRole(preferredRole);
  if (!selectedRole) return false;
  const controllerToken = tokenForRole(selectedRole);
  if (!controllerToken) return false;

  try {
    controllerBotInstance = new Telegraf(controllerToken);
    const deliveryToken = await getSetting<string>('delivery_bot_token', '');
    configuredDeliveryToken = deliveryToken;
    runtimeDeliveryToken = deliveryToken;
    isDeliveryBotConfigured = Boolean(deliveryToken);
    deliveryBotInstance = deliveryToken ? new Telegraf(deliveryToken) : null;
    if (!deliveryBotInstance) {
      console.warn('[TelegramBot] No delivery bot token configured. Public commands will be unavailable.');
    }

    setupBots(controllerBotInstance, deliveryBotInstance);
    const webhookUrl = `${config.webhookUrl}${config.webhookPath}`;

    await controllerBotInstance.telegram.setWebhook(webhookUrl, {
      secret_token: config.webhookSecret,
      drop_pending_updates: false,
    });
    if (deliveryBotInstance) {
      await deliveryBotInstance.telegram.getMe();
      await deliveryBotInstance.telegram.setWebhook(webhookUrl, {
        secret_token: config.webhookSecret,
        drop_pending_updates: false,
      });
      isDeliveryBotActive = true;
    }

    if (!webhookRouteRegistered) {
      app.use(controllerBotInstance.webhookCallback(config.webhookPath));
      if (deliveryBotInstance) app.use(deliveryBotInstance.webhookCallback(config.webhookPath));
      webhookRouteRegistered = true;
    }

    setActiveBotRole(selectedRole);
    runtimeFailoverAttempted = selectedRole !== preferredRole;
    isWebhookActive = true;
    isPollingActive = false;
    activeTransportMode = 'webhook';
    console.log(`[TelegramBot] Webhook enabled for controller role=${selectedRole} at ${webhookUrl}`);
    return true;
  } catch (err: unknown) {
    console.error('[TelegramBot] Webhook startup failed; cleaning up and trying long polling:', err);
    stopBotPolling();
    return startBotPolling();
  }
}

export async function startBotPolling(): Promise<boolean> {
  if (controllerBotInstance || deliveryBotInstance || isPollingActive || isWebhookActive) {
    stopBotPolling();
  }

  let deliveryToken = '';
  try { deliveryToken = await getSetting<string>('delivery_bot_token', ''); }
  catch (error) { console.warn('[TelegramBot] Delivery config unavailable; starting controller only:', error); }
  configuredDeliveryToken = deliveryToken;
  isDeliveryBotConfigured = Boolean(deliveryToken);
  isDeliveryBotActive = false;
  if (deliveryRecoveryTimer) { clearTimeout(deliveryRecoveryTimer); deliveryRecoveryTimer = null; }
  deliveryRecoveryDelayMs = 15_000;
  const preferredRole = getStoredActiveBotRole();
  const roles: Array<'primary' | 'backup'> = [
    preferredRole,
    preferredRole === 'primary' ? 'backup' : 'primary',
  ];
  let lastError: unknown = null;

  for (const role of roles) {
    const controllerToken = tokenForRole(role);
    if (!controllerToken) continue;

    try {
      controllerBotInstance = new Telegraf(controllerToken);
      deliveryBotInstance = deliveryToken ? new Telegraf(deliveryToken) : null;
      runtimeDeliveryToken = deliveryToken;
      if (!deliveryBotInstance) {
        console.warn('[TelegramBot] No delivery bot token configured. Public commands will be unavailable.');
      }

      setupBots(controllerBotInstance, deliveryBotInstance);
      await controllerBotInstance.telegram.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
      if (deliveryBotInstance) {
        await deliveryBotInstance.telegram.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
      }

      // The controller is the control plane: launch and verify it independently.
      // A delivery bot outage must never tear down a healthy controller.
      await controllerBotInstance.launch({ dropPendingUpdates: false });
      isPollingActive = true;
      isWebhookActive = false;
      activeTransportMode = 'polling';

      setActiveBotRole(role);
      runtimeFailoverAttempted = role !== preferredRole;
      console.log(`[TelegramBot] Controller long polling started | role=${role} | fallback=${runtimeFailoverAttempted}.`);

      if (deliveryBotInstance) {
        await startDeliveryBotWithRecovery();
      }
      return true;
    } catch (err) {
      lastError = err;
      console.error(`[TelegramBot] Startup failed for controller role=${role}; cleaning up before trying another role:`, err);
      // Always stop partially launched instances, even before the active flag is set.
      stopBotPolling();
    }
  }

  if (lastError) console.error('[TelegramBot] All configured controller bot roles failed to start.');
  return false;
}

export function isBotRoleConfigured(role: 'primary' | 'backup'): boolean {
  return Boolean(tokenForRole(role));
}

export async function switchBotRole(role: 'primary' | 'backup'): Promise<boolean> {
  if (!isBotRoleConfigured(role)) return false;
  const previousRole = getStoredActiveBotRole();
  if (previousRole === role) return true;

  const previousMode = activeTransportMode;
  const wasActive = isBotActive();
  setActiveBotRole(role);

  if (!wasActive) {
    runtimeFailoverAttempted = false;
    return true;
  }

  const started = previousMode === 'webhook' && webhookApp
    ? await startBotWebhook(webhookApp)
    : await startBotPolling();

  if (started) return getStoredActiveBotRole() === role;

  setActiveBotRole(previousRole);
  if (previousMode === 'webhook' && webhookApp) {
    await startBotWebhook(webhookApp);
  } else {
    await startBotPolling();
  }
  return false;
}

export function stopBotPolling(): void {
  if (deliveryRecoveryTimer) { clearTimeout(deliveryRecoveryTimer); deliveryRecoveryTimer = null; }
  deliveryRecoveryDelayMs = 15_000;
  deliveryStartInProgress = false;
  // Telegraf may have launched one instance before another instance failed.
  // Stop every constructed instance regardless of the aggregate active flag.
  if (controllerBotInstance) {
    try { controllerBotInstance.stop('Stopping controller bot'); } catch {}
  }
  if (deliveryBotInstance) {
    try { deliveryBotInstance.stop('Stopping delivery bot'); } catch {}
  }
  isPollingActive = false;
  isDeliveryBotActive = false;
  configuredDeliveryToken = '';
  isWebhookActive = false;
  activeTransportMode = 'offline';
  controllerBotInstance = null;
  deliveryBotInstance = null;
}
export async function stopBotRuntime(): Promise<void> {
  if (webhookRecoveryTimer) { clearTimeout(webhookRecoveryTimer); webhookRecoveryTimer = null; }
  if (pendingNotFoundWatcher) { clearInterval(pendingNotFoundWatcher); pendingNotFoundWatcher = null; }

  stopBotPolling();
  console.log('[TelegramBot] Runtime stopped.');
}

export function getBotRuntimeStatus(): {
  active: boolean;
  controllerActive: boolean;
  deliveryActive: boolean;
  deliveryConfigured: boolean;
  mode: 'webhook' | 'polling' | 'offline';
  fallback: boolean;
} {
  return {
    active: isPollingActive || isWebhookActive,
    controllerActive: isPollingActive || isWebhookActive,
    deliveryActive: isDeliveryBotActive || (isWebhookActive && Boolean(deliveryBotInstance)),
    deliveryConfigured: isDeliveryBotConfigured,
    mode: activeTransportMode,
    fallback: runtimeFailoverAttempted,
  };
}

// The controller is the runtime's critical control plane. Delivery status is reported separately.
export function isBotActive(): boolean { return isPollingActive || isWebhookActive; }

