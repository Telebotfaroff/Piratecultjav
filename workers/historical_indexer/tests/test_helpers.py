from datetime import datetime, timezone
import unittest

from workers.historical_indexer.main import BotApiError, media_payload, unix_datetime


class HistoricalIndexerHelperTests(unittest.TestCase):
    def test_unix_timestamp_becomes_utc_datetime(self):
        result = unix_datetime(1793707200)
        self.assertEqual(result.tzinfo, timezone.utc)

    def test_invalid_timestamp_stays_none(self):
        self.assertIsNone(unix_datetime(None))
        self.assertIsNone(unix_datetime("not-a-timestamp"))

    def test_video_media_is_detected(self):
        message = {"video": {"file_id": "file-1", "file_unique_id": "unique-1", "file_size": 1234}}
        media = media_payload(message)
        self.assertIsNotNone(media)
        self.assertEqual(media[0], "video")
        self.assertEqual(media[1]["file_unique_id"], "unique-1")

    def test_largest_photo_variant_is_selected(self):
        message = {"photo": [{"file_id": "small"}, {"file_id": "large"}]}
        media = media_payload(message)
        self.assertEqual(media[0], "photo")
        self.assertEqual(media[1]["file_id"], "large")

    def test_text_only_message_has_no_media_metadata(self):
        self.assertIsNone(media_payload({"text": "plain channel post"}))

    def test_bot_api_error_preserves_retry_after(self):
        error = BotApiError("Too Many Requests", 429, 17)
        self.assertEqual(error.error_code, 429)
        self.assertEqual(error.retry_after, 17)


if __name__ == "__main__":
    unittest.main()
