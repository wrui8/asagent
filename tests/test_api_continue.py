from __future__ import annotations

import asyncio

import pytest
from api_helpers import (
    FakeRuntime,
    auth,
    create_admin,
    create_user,
    login,
    wait_idle,
    wait_status,
)
from fastapi.testclient import TestClient

from asagent.runtime.state import SessionStatus


def _new_session(client: TestClient, token: str) -> str:
    resp = client.post(
        "/api/sessions",
        json={"profile": "assistant", "input": "你好"},
        headers=auth(token),
    )
    assert resp.status_code == 202, resp.text
    session_id = resp.json()["session_id"]
    wait_status(client, token, session_id)
    wait_idle(client, session_id)
    return session_id


def _capture_runtime(client: TestClient) -> list[FakeRuntime]:
    """替换运行时工厂，记录 continue 提交给内核的参数。"""
    store = client.app.state.store
    calls: list[FakeRuntime] = []

    def factory(_cfg, _profile, **_kw):
        runtime = FakeRuntime(store)
        calls.append(runtime)
        return runtime

    client.app.state.jobs.runtime_factory = factory
    return calls


def test_continue_appends_round_to_same_session(api_client: TestClient) -> None:
    admin = create_admin(api_client)
    token = login(api_client, "root")
    session_id = _new_session(api_client, token)
    calls = _capture_runtime(api_client)

    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "继续问"},
        headers=auth(token),
    )
    assert resp.status_code == 202, resp.text
    assert resp.json()["session_id"] == session_id
    wait_status(api_client, token, session_id)

    detail = api_client.get(
        f"/api/sessions/{session_id}", headers=auth(token)
    ).json()
    assert detail["status"] == "done"
    assert detail["final_answer"] == "完成：继续问"
    # 第一轮 1 步 + 本轮 1 步；步数为累计值
    assert detail["step"] == 2

    messages = api_client.get(
        f"/api/sessions/{session_id}/messages", headers=auth(token)
    ).json()
    assert [message["role"] for message in messages] == ["user", "user"]

    # 续聊没有新建会话；内核收到累计步数上限（1 + 默认 12）
    assert calls[0].last_call["continuation"] is True
    assert calls[0].last_call["max_steps"] == 13
    listed = api_client.get("/api/sessions", headers=auth(token)).json()
    assert [item["session_id"] for item in listed] == [session_id]

    # 按轮增量记账：两轮各 ¥0.001，日成本不应因累计 state.cost 而重复计费
    assert abs(api_client.app.state.web.daily_cost(admin["id"]) - 0.002) < 1e-9


@pytest.mark.parametrize("outcome", ["done", "cancel", "factory_failure"])
def test_queued_followup_is_visible_before_runtime_starts(
    api_client: TestClient, monkeypatch, outcome: str
) -> None:
    create_admin(api_client)
    token = login(api_client, "root")
    session_id = _new_session(api_client, token)
    path = f"/api/sessions/{session_id}"
    headers = auth(token)
    previous = api_client.get(path, headers=headers).json()
    history = api_client.get(path + "/messages", headers=headers).json()
    gate = asyncio.Semaphore(0)
    monkeypatch.setattr(api_client.app.state.jobs, "_sem", gate)
    calls = _capture_runtime(api_client)
    if outcome == "factory_failure":
        def unavailable(*_args, **_kwargs):
            raise RuntimeError("runtime unavailable")

        monkeypatch.setattr(api_client.app.state.jobs, "runtime_factory", unavailable)
    try:
        accepted = api_client.post(path + "/continue", json={"input": "继续问"}, headers=headers)
        assert accepted.status_code == 202
        queued = api_client.get(path, headers=headers).json()
        assert queued["status"] == "running"
        assert queued["final_answer"] == previous["final_answer"]
        assert api_client.get(path + "/messages", headers=headers).json() == history
        assert not calls
        if outcome == "cancel":
            assert api_client.post(path + "/cancel", headers=headers).status_code == 200
            wait_idle(api_client, session_id)
            failed = api_client.get(path, headers=headers).json()
            assert failed["status"] == "failed"
            assert failed["final_answer"] == previous["final_answer"]
            assert failed["error"] == "用户取消"
            assert not calls
    finally:
        api_client.portal.call(gate.release)
    if outcome == "done":
        done = wait_status(api_client, token, session_id, expected="done")
        assert done["final_answer"] == "完成：继续问"
        assert len(calls) == 1
    elif outcome == "factory_failure":
        failed = wait_status(api_client, token, session_id, expected="failed")
        assert "runtime unavailable" in failed["error"]
        assert failed["final_answer"] == previous["final_answer"]


def test_followup_cancelled_before_task_starts_releases_its_slot(api_client: TestClient) -> None:
    create_admin(api_client)
    token = login(api_client, "root")
    session_id = _new_session(api_client, token)
    jobs = api_client.app.state.jobs
    state = api_client.app.state.store.load_state(session_id)
    calls = _capture_runtime(api_client)

    def submit_and_cancel() -> None:
        jobs.submit_continue(
            session_id=session_id, owner_id=state.owner_id, profile=state.profile,
            user_input="继续问", max_steps=12, max_cost_cny=None,
        )
        assert jobs.cancel(session_id)

    api_client.portal.call(submit_and_cancel)
    failed = wait_status(api_client, token, session_id, expected="failed")
    assert failed["error"] == "用户取消"
    assert failed["final_answer"] == state.final_answer
    assert not calls
    assert jobs.running_for(state.owner_id) == 0


def test_continue_requires_owner(api_client: TestClient) -> None:
    create_admin(api_client)
    create_user(api_client, "alice")
    create_user(api_client, "eve")
    alice = login(api_client, "alice")
    eve = login(api_client, "eve")
    session_id = _new_session(api_client, alice)

    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(eve),
    )
    assert resp.status_code == 404


def test_continue_rejects_busy_or_invalid_states(api_client: TestClient) -> None:
    create_admin(api_client)
    token = login(api_client, "root")
    session_id = _new_session(api_client, token)

    store = api_client.app.state.store
    state = store.load_state(session_id)

    state.status = SessionStatus.AWAITING_APPROVAL
    store.save_state(state)
    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(token),
    )
    assert resp.status_code == 409
    assert resp.json()["code"] == "approval_pending"

    state.status = SessionStatus.RUNNING
    store.save_state(state)
    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(token),
    )
    assert resp.status_code == 409
    assert resp.json()["code"] == "invalid_state"

    state.status = SessionStatus.DONE
    store.save_state(state)
    api_client.app.state.jobs.is_running = lambda _sid: True
    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(token),
    )
    assert resp.status_code == 409
    assert resp.json()["code"] == "already_running"


def test_continue_respects_daily_and_concurrency_quotas(api_client: TestClient) -> None:
    admin = create_admin(api_client)
    token = login(api_client, "root")
    session_id = _new_session(api_client, token)

    api_client.app.state.web.set_quota(
        admin["id"],
        max_cost_per_session=0.5,
        daily_cost_limit=1.0,
        concurrent_sessions=1,
    )
    api_client.app.state.web.add_cost(admin["id"], 10.0)
    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(token),
    )
    assert resp.status_code == 429
    assert resp.json()["code"] == "daily_quota_exceeded"

    api_client.app.state.web.set_quota(
        admin["id"],
        max_cost_per_session=0.5,
        daily_cost_limit=100.0,
        concurrent_sessions=1,
    )
    api_client.app.state.jobs.running_for = lambda _owner: 1
    resp = api_client.post(
        f"/api/sessions/{session_id}/continue",
        json={"input": "hi"},
        headers=auth(token),
    )
    assert resp.status_code == 429
    assert resp.json()["code"] == "concurrency_exceeded"
