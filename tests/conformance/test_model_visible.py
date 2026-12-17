import pytest

from . import harness

OLD = harness.PYTHON_SENTENCES["src/run.sh"][0]
NEW = harness.APPROVED_SENTENCES[OLD][0]


def test_the_container_session_differs_from_python_only_by_approved_sentences():
    assert harness.unapproved_sentences(harness.container_text()) == ""
    assert [approval for _, approval in harness.APPROVED_SENTENCES.values()] == ["maintainer, 2026-12-17"]


@pytest.mark.parametrize("mutate", [
    lambda text: text.replace(NEW, OLD),
    lambda text: text.replace(NEW, NEW.replace("never restarted", "restarted on edits")),
    lambda text: text.replace(NEW, NEW + "\n# The runtime source is in src/."),
    lambda text: text.replace(NEW + "\n", ""),
], ids=["reverted", "reworded", "added", "removed"])
def test_any_other_sentence_in_the_container_session_fails_the_check(mutate):
    delivered = harness.container_text()
    mutated = {**delivered, "src/run.sh": mutate(delivered["src/run.sh"])}
    assert mutated != delivered
    assert harness.unapproved_sentences(mutated) != ""


def test_a_text_file_added_to_the_container_session_fails_the_check():
    assert harness.unapproved_sentences({**harness.container_text(), "src/NOTES.sh": "# Source edits reload.\n"})


def test_any_model_visible_change_in_a_request_fails_the_check():
    want = harness.expected("chat_text_only")
    sentence = "Nothing else is decided for you."
    assert sentence in want["requests/001"]
    got = {**want, "requests/001": want["requests/001"].replace(sentence, "Something else is decided for you.")}
    assert harness.diff(want, want) == ""
    assert "Something else is decided for you." in harness.diff(want, got)
