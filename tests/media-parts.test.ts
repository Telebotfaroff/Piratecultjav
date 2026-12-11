import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMediaPartSequence, type MediaPart } from '../src/services/mediaParts.ts';

function part(partNumber: number, messageId: number, partTotal = 3): MediaPart {
  return {
    id: String(messageId),
    source_chat_id: '-100123',
    source_message_id: messageId,
    part_number: partNumber,
    part_total: partTotal,
    caption: null,
    media_type: 'video',
    file_size: null,
  };
}

test('validates complete multipart sequences and sorts by numerical part number', () => {
  const result = validateMediaPartSequence({
    expected_parts: 3,
    parts: [part(3, 303), part(1, 101), part(2, 202)],
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.orderedParts.map(item => item.part_number), [1, 2, 3]);
});

test('detects missing multipart numbers even when the row count looks close', () => {
  const result = validateMediaPartSequence({
    expected_parts: 3,
    parts: [part(1, 101), part(3, 303)],
  });
  assert.equal(result.complete, false);
  assert.deepEqual(result.missingParts, [2]);
});

test('detects duplicate part numbers instead of delivering duplicate files as a complete set', () => {
  const result = validateMediaPartSequence({
    expected_parts: 3,
    parts: [part(1, 101), part(1, 102), part(2, 202)],
  });
  assert.equal(result.complete, false);
  assert.deepEqual(result.duplicateParts, [1]);
});

test('infers the expected total from part metadata when the group total is absent', () => {
  const result = validateMediaPartSequence({
    expected_parts: null,
    parts: [part(2, 202), part(1, 101)],
  });
  assert.equal(result.expectedParts, 3);
  assert.equal(result.complete, false);
  assert.deepEqual(result.missingParts, [3]);
});
