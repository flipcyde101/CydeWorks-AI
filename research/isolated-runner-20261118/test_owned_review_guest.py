import unittest
from unittest.mock import patch
from types import SimpleNamespace

import guest


class OwnedReviewProtocolTest(unittest.TestCase):
    def test_read_only_mounts_are_required_before_the_reviewer_signals_readiness(self):
        for writable in ("/", "/work", "/input/limits.py", "/input/measurement.py"):
            with self.subTest(writable=writable), patch.object(guest, "limit"), \
                 patch.object(guest.os, "statvfs", side_effect=lambda path: SimpleNamespace(
                     f_flag=0 if str(path) == writable else guest.os.ST_RDONLY
                 )), patch.object(guest, "emit") as emit, patch.object(guest, "receive") as receive:
                with self.assertRaisesRegex(RuntimeError, "read-only"):
                    guest.owned_generate("review")
                emit.assert_not_called()
                receive.assert_not_called()

    def test_fixed_review_mode_refuses_a_build_scope(self):
        with patch.object(guest, "limit"), patch.object(guest.os, "statvfs", return_value=SimpleNamespace(
            f_flag=guest.os.ST_RDONLY
        )), patch.object(guest, "emit") as emit, patch.object(
            guest, "receive", return_value={"type": "scope", "request": "synthetic build"}
        ):
            with self.assertRaisesRegex(ValueError, "scope mode"):
                guest.owned_generate("review")
        emit.assert_called_once_with({"type": "ready", "profile": "opencode-qwen-review", "workReadOnly": True})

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
