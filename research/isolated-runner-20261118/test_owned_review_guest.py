import unittest
from unittest.mock import patch

import guest


class OwnedReviewProtocolTest(unittest.TestCase):
    def test_review_only_emits_opinion_and_end_marker(self):
        with patch.object(guest, "emit") as emit, \
             patch.object(guest, "receive", side_effect=AssertionError("reviewer awaited an apply frame")), \
             patch.object(guest.Path, "write_text", side_effect=AssertionError("reviewer wrote a file")):
            guest.finish_owned_model("review", "synthetic opinion")
        self.assertEqual([call.args[0] for call in emit.call_args_list], [
            {"type": "proposal", "text": "synthetic opinion"},
            {"type": "review-done"},
        ])

    def test_unknown_mode_never_emits_or_applies(self):
        with patch.object(guest, "emit") as emit, patch.object(guest, "receive") as receive:
            with self.assertRaisesRegex(ValueError, "scope mode"):
                guest.finish_owned_model("apply", "unapproved")
        emit.assert_not_called()
        receive.assert_not_called()
