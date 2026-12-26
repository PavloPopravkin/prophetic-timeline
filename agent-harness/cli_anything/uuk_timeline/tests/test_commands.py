"""Exercise the actual Click commands without a running API."""

import json
from unittest.mock import patch

import pytest
from cli_anything.uuk_timeline.uuk_timeline_cli import APIClient, cli
from click.testing import CliRunner


@pytest.mark.parametrize("order", [["1"], ["1", "1"], ["2", "3"], ["1", "2", "2"]])
def test_reorder_rejects_non_permutations(order):
    data = {"scenes": [{"id": 1}, {"id": 2}]}
    with patch.object(APIClient, "get", return_value=data), patch.object(APIClient, "put") as put:
        result = CliRunner().invoke(cli, ["scene", "reorder", *order])
    assert result.exit_code == 1
    assert "Error:" in result.output
    put.assert_not_called()


def test_reorder_preserves_the_full_document():
    data = {"name": "Demo", "scenes": [{"id": 8, "title": "First"}, {"id": 2}]}
    with patch.object(APIClient, "get", return_value=data), patch.object(APIClient, "put") as put:
        result = CliRunner().invoke(cli, ["scene", "reorder", "2", "8"])
    assert result.exit_code == 0
    assert json.loads(result.output) == {"order": [2, 8]}
    put.assert_called_once_with("/api/scenes", {
        "name": "Demo", "scenes": [{"id": 2}, {"id": 8, "title": "First"}],
    })


def test_search_encodes_the_entire_query():
    from urllib.parse import parse_qs, urlsplit

    query = "снег & лёд + #1"
    with patch.object(APIClient, "get", return_value={}) as get:
        result = CliRunner().invoke(cli, ["image", "search", "-q", query, "--per-page", "3"])
    assert result.exit_code == 0
    url = get.call_args.args[0]
    assert url.isascii() and " " not in url
    assert parse_qs(urlsplit(url).query) == {"q": [query], "source": ["pexels"], "per_page": ["3"]}


@pytest.mark.parametrize("count", ["0", "41"])
def test_search_validates_result_count(count):
    with patch.object(APIClient, "get") as get:
        result = CliRunner().invoke(cli, ["image", "search", "-q", "cloud", "--per-page", count])
    assert result.exit_code == 2
    get.assert_not_called()


def test_repl_keeps_selected_server_after_invalid_input(monkeypatch):
    monkeypatch.setenv("UUK_SERVER", "http://default.invalid")
    with patch("cli_anything.uuk_timeline.uuk_timeline_cli._skin", None), \
            patch.object(APIClient, "get", autospec=True, return_value={"scenes": []}) as get:
        result = CliRunner().invoke(cli, ["--server", "http://selected.invalid"],
                                    input='"broken\nscenes get\nexit\n')
    assert result.exit_code == 0
    assert get.call_count == 1
    assert get.call_args.args[0].base_url == "http://selected.invalid"
