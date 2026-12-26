"""Exercise the actual Click commands without a running API."""

import json
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from cli_anything.uuk_timeline.uuk_timeline_cli import APIClient, cli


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
