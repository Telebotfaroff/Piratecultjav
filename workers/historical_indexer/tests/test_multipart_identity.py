import unittest

from workers.historical_indexer.main import HistoricalIndexer


class MultipartIdentityTests(unittest.TestCase):
    def test_same_code_different_titles_are_separate(self):
        first = HistoricalIndexer.multipart_identity("CEMD-924 Part 1/2 - Original Edition", "CEMD-924")
        second = HistoricalIndexer.multipart_identity("CEMD-924 Part 1/2 - Director Cut", "CEMD-924")
        self.assertNotEqual(first, second)

    def test_same_title_different_codes_are_separate(self):
        first = HistoricalIndexer.multipart_identity("CEMD-924 Part 1/2 - Special", "CEMD-924")
        second = HistoricalIndexer.multipart_identity("ABW-123 Part 1/2 - Special", "ABW-123")
        self.assertNotEqual(first, second)

    def test_part_label_does_not_change_identity(self):
        first = HistoricalIndexer.multipart_identity("CEMD-924 Part 1/2 - Special Edition", "CEMD-924")
        second = HistoricalIndexer.multipart_identity("CEMD-924 Part 2/2 - Special Edition", "CEMD-924")
        self.assertEqual(first, second)

    def test_same_title_without_code_has_stable_identity(self):
        first = HistoricalIndexer.multipart_identity("Part 1/2 - A Special Release", None)
        second = HistoricalIndexer.multipart_identity("Part 2/2 - A Special Release", None)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
