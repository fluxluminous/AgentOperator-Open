"""Apple push sender for Push to Talk replies (app/apns.py), with Apple's endpoint mocked.

Covers: the key read only through the secret helper (faked here), "not configured" without it, the
JWT (ES256, kid, iss, reused 50 min), the exact request (host per aps-environment, topic,
push type, priority, expiry), success, an expired device token, a bad or refused key,
throttling, retries only when Apple refused the first try, and the curl transport (nothing
secret on its command line).
"""

import asyncio
import json
import logging

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from app import apns

TOKEN = "ab" * 32
BUNDLE = "com.example.agentoperator"


def make_key():
    k = ec.generate_private_key(ec.SECP256R1())
    pem = k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                          serialization.NoEncryption()).decode()
    return k, pem


KEY, PEM = make_key()


def reader(values: dict):
    calls = []

    def read(name):
        calls.append(name)
        return values.get(name)
    read.calls = calls
    return read


class Clock:
    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class FakeTransport:
    name = "fake"

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    async def post(self, url, headers, body, timeout=10):
        self.requests.append({"url": url, "headers": dict(headers), "body": body})
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        status, reason = r
        return apns.Response(status, {"apns-id": "A-1"} if status == 200 else {},
                             b"" if status == 200 else json.dumps({"reason": reason}).encode())

    async def close(self):
        pass


async def no_sleep(s):
    pass


def sender(transport, values=None, clock=None, tmp_path=None, config=None):
    cfg = None
    if config is not None:
        cfg = tmp_path / "ptt_push.json"
        cfg.write_text(json.dumps(config))
    values = {apns.KEY_NAME: PEM, apns.KEY_ID_NAME: "KEY1234567"} if values is None else values
    clock = clock or Clock()
    keys = apns.KeySource(cfg, reader=reader(values), clock=clock)
    return apns.ApnsSender(keys, transport=transport, clock=clock, sleep=no_sleep), keys


def send(s, env="production", payload=None):
    return asyncio.run(s.send_ptt(TOKEN, env, BUNDLE, payload or {"aps": {}, "activeSpeaker": "Atlas"}))


# -- the key ---------------------------------------------------------------------------

def test_pem_normalized_from_a_flattened_paste():
    flat = PEM.replace("\n", " ")
    assert apns.load_key(flat).curve.name == "secp256r1"
    body = "".join(PEM.strip().splitlines()[1:-1])
    assert apns.load_key(body).curve.name == "secp256r1"  # bare base64 too


def test_garbage_or_wrong_key_type_is_a_bad_key():
    with pytest.raises(apns.BadKey):
        apns.load_key("not a key at all!")
    with pytest.raises(apns.BadKey):
        apns.load_key("QUJD")  # base64, but not a key
    from cryptography.hazmat.primitives.asymmetric import rsa
    r = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    with pytest.raises(apns.BadKey, match="EC P-256"):
        apns.load_key(r)


def test_no_key_means_not_configured_and_nothing_is_sent():
    t = FakeTransport()
    s, keys = sender(t, values={})
    res = send(s)
    assert not res.ok and res.reason.startswith("not configured") and "apns-ptt-p8" in res.reason
    assert t.requests == []
    st = asyncio.run(s.status())
    assert st["configured"] is False and st["why"].startswith("not configured")


def test_missing_key_is_asked_again_at_most_once_a_minute():
    clock = Clock()
    read = reader({})
    keys = apns.KeySource(None, reader=read, clock=clock)
    keys.load(), keys.load(), keys.load()
    assert read.calls == [apns.KEY_NAME]
    clock.t += 61
    keys.load()
    assert read.calls == [apns.KEY_NAME, apns.KEY_NAME]


def test_key_without_key_id_is_not_configured(tmp_path):
    s, _ = sender(FakeTransport(), values={apns.KEY_NAME: PEM})
    assert "key id" in send(s).reason


def test_key_id_and_team_from_config(tmp_path):
    t = FakeTransport((200, ""))
    s, _ = sender(t, values={apns.KEY_NAME: PEM}, tmp_path=tmp_path, config={"key_id": "cfgkey0001", "team_id": "TEAM000001"})
    assert send(s).ok
    h = jwt.get_unverified_header(t.requests[0]["headers"]["authorization"].split()[1])
    assert h["kid"] == "CFGKEY0001"
    claims = jwt.decode(t.requests[0]["headers"]["authorization"].split()[1], KEY.public_key(), algorithms=["ES256"])
    assert claims["iss"] == "TEAM000001"


def test_unreadable_key_reports_bad_key():
    t = FakeTransport()
    s, _ = sender(t, values={apns.KEY_NAME: "-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----",
                             apns.KEY_ID_NAME: "KEY1234567"})
    res = send(s)
    assert not res.ok and res.reason.startswith("bad key") and t.requests == []


# -- the request ---------------------------------------------------------------------------

def test_success_request_shape_production():
    t = FakeTransport((200, ""))
    s, _ = sender(t)
    res = send(s, payload={"aps": {}, "activeSpeaker": "Atlas", "sid": "s1", "turn": "t1"})
    assert res.ok and res.status == 200 and res.attempts == 1 and res.apns_id == "A-1"
    (r,) = t.requests
    assert r["url"] == f"https://api.push.apple.com/3/device/{TOKEN}"
    h = r["headers"]
    assert h["apns-push-type"] == "pushtotalk"
    assert h["apns-topic"] == BUNDLE + ".voip-ptt"
    assert h["apns-priority"] == "10" and h["apns-expiration"] == "0"
    assert json.loads(r["body"]) == {"aps": {}, "activeSpeaker": "Atlas", "sid": "s1", "turn": "t1"}
    token = h["authorization"].split()[1]
    assert jwt.get_unverified_header(token) == {"alg": "ES256", "kid": "KEY1234567", "typ": "JWT"}
    claims = jwt.decode(token, KEY.public_key(), algorithms=["ES256"])  # signed by the key
    assert claims == {"iss": apns.DEFAULT_TEAM, "iat": 1_000_000}


def test_development_build_goes_to_the_sandbox():
    t = FakeTransport((200, ""))
    s, _ = sender(t)
    assert send(s, env="development").ok
    assert t.requests[0]["url"].startswith("https://api.sandbox.push.apple.com/3/device/")


def test_jwt_reused_for_50_minutes_then_made_again():
    clock = Clock()
    t = FakeTransport((200, ""), (200, ""), (200, ""))
    s, _ = sender(t, clock=clock)
    send(s)
    clock.t += 49 * 60
    send(s)
    clock.t += 2 * 60
    send(s)
    auth = [r["headers"]["authorization"] for r in t.requests]
    assert auth[0] == auth[1] and auth[2] != auth[1]


def test_key_read_once_then_kept():
    t = FakeTransport((200, ""), (200, ""))
    s, keys = sender(t)
    send(s), send(s)
    assert keys.reader.calls == [apns.KEY_NAME, apns.KEY_ID_NAME]


# -- Apple's answers ---------------------------------------------------------------------------

def test_expired_device_token_is_dropped_and_not_retried():
    t = FakeTransport((410, "Unregistered"))
    s, _ = sender(t)
    res = send(s)
    assert not res.ok and res.status == 410 and res.drop_token and res.reason == "Unregistered"
    assert len(t.requests) == 1


def test_bad_device_token_is_dropped():
    for reason in ("BadDeviceToken", "DeviceTokenNotForTopic"):
        t = FakeTransport((400, reason))
        s, _ = sender(t)
        assert send(s).drop_token


def test_expired_provider_token_gets_one_retry_with_a_new_jwt():
    t = FakeTransport((403, "ExpiredProviderToken"), (200, ""))
    s, _ = sender(t)
    res = send(s)
    assert res.ok and res.attempts == 2
    a, b = (r["headers"]["authorization"] for r in t.requests)
    assert a != b  # a new JWT (same claims in the same second, a fresh ECDSA signature)
    assert t.requests[0]["headers"]["apns-id"] == t.requests[1]["headers"]["apns-id"]


def test_refused_key_is_not_retried_and_reported(tmp_path):
    clock = Clock()
    t = FakeTransport((403, "InvalidProviderToken"))
    s, keys = sender(t, clock=clock)
    res = send(s)
    assert not res.ok and res.status == 403 and len(t.requests) == 1
    st = asyncio.run(s.status())
    assert st["configured"] is False and "refused" in st["why"]
    assert send(s).reason.startswith("bad key")  # not asked again for 10 minutes
    assert len(t.requests) == 1


def test_throttled_waits_a_minute_without_calling_apple():
    clock = Clock()
    t = FakeTransport((429, "TooManyRequests"), (200, ""))
    s, _ = sender(t, clock=clock)
    res = send(s)
    assert not res.ok and res.status == 429 and len(t.requests) == 1
    res = send(s)
    assert not res.ok and res.reason.startswith("throttled") and len(t.requests) == 1
    clock.t += 61
    assert send(s).ok and len(t.requests) == 2


def test_server_error_retried_once():
    t = FakeTransport((503, "ServiceUnavailable"), (200, ""))
    s, _ = sender(t)
    assert send(s).ok and len(t.requests) == 2
    t = FakeTransport((500, "InternalServerError"), (500, "InternalServerError"))
    s, _ = sender(t)
    res = send(s)
    assert not res.ok and len(t.requests) == 2


def test_network_retry_only_when_nothing_reached_apple():
    t = FakeTransport(apns.TransportError("curl exit 7", definite=True), (200, ""))
    s, _ = sender(t)
    assert send(s).ok and len(t.requests) == 2
    t = FakeTransport(apns.TransportError("curl exit 28", definite=False), (200, ""))
    s, _ = sender(t)
    res = send(s)
    assert not res.ok and res.reason.startswith("network") and len(t.requests) == 1  # may have arrived


def test_nothing_secret_in_the_logs(caplog):
    caplog.set_level(logging.DEBUG)
    t = FakeTransport((200, ""), (410, "Unregistered"))
    s, _ = sender(t)
    send(s), send(s)
    text = caplog.text
    body = "".join(PEM.strip().splitlines()[1:-1])
    assert TOKEN not in text and body[:40] not in text and "bearer" not in text.lower()


# -- transports ------------------------------------------------------------------------------

def test_curl_transport_takes_everything_on_stdin_and_parses_http2():
    seen = {}

    async def runner(argv, stdin, timeout):
        seen["argv"], seen["stdin"] = argv, stdin.decode()
        return 0, (b"HTTP/2 200 \r\napns-id: 1F2E\r\napns-unique-id: x\r\n\r\n")
    t = apns.CurlTransport(runner=runner)
    body = json.dumps({"aps": {}, "activeSpeaker": 'Atlas "the" agent\\'}).encode()
    r = asyncio.run(t.post("https://api.push.apple.com/3/device/" + TOKEN,
                           {"authorization": "bearer SECRETJWT", "apns-push-type": "pushtotalk"}, body))
    assert r.status == 200 and r.headers["apns-id"] == "1F2E" and r.body == b""
    assert seen["argv"] == ["/usr/bin/curl", "--config", "-"]  # no token, JWT or URL on the command line
    cfg = seen["stdin"]
    assert "http2" in cfg.splitlines() and 'header = "authorization: bearer SECRETJWT"' in cfg
    assert 'proto = "=https"' in cfg
    # the body survives curl's config quoting
    line = next(x for x in cfg.splitlines() if x.startswith("data-binary = "))
    quoted = line[len("data-binary = "):]
    assert json.loads(quoted[1:-1].replace('\\"', '"').replace("\\\\", "\\")) == json.loads(body)


def test_curl_transport_error_body_and_exit_codes():
    async def err(argv, stdin, timeout):
        return 0, b'HTTP/2 410 \r\napns-id: 9\r\n\r\n{"reason":"Unregistered","timestamp":1}'
    r = asyncio.run(apns.CurlTransport(runner=err).post("https://x/3/device/a", {}, b"{}"))
    assert r.status == 410 and json.loads(r.body)["reason"] == "Unregistered"

    for rc, definite in ((7, True), (6, True), (35, True), (28, False), (56, False)):
        async def fail(argv, stdin, timeout, rc=rc):
            return rc, b""
        with pytest.raises(apns.TransportError) as e:
            asyncio.run(apns.CurlTransport(runner=fail).post("https://x/3/device/a", {}, b"{}"))
        assert e.value.definite is definite


def test_httpx_transport_with_apple_mocked():
    seen = []

    def handler(req: httpx.Request):
        seen.append(req)
        if req.url.path.endswith("/dead"):
            return httpx.Response(410, json={"reason": "ExpiredToken"})
        return httpx.Response(200, headers={"apns-id": "Z"})
    t = apns.HttpxTransport(client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))

    async def go():
        ok = await t.post("https://api.push.apple.com/3/device/live", {"apns-push-type": "pushtotalk"}, b"{}")
        dead = await t.post("https://api.push.apple.com/3/device/dead", {}, b"{}")
        await t.close()
        return ok, dead
    ok, dead = asyncio.run(go())
    assert ok.status == 200 and ok.headers["apns-id"] == "Z" and seen[0].headers["apns-push-type"] == "pushtotalk"
    assert dead.status == 410

    s, _ = sender(FakeTransport((410, "ExpiredToken")))
    assert send(s).drop_token
