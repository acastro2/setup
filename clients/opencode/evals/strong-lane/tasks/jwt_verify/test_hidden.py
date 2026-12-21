import base64
import hashlib
import hmac
import inspect
import json

import pytest

import solution
from solution import InvalidToken, verify_jwt

SECRET = b"s3cret-key"
NOW = 1_800_000_000


def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def make(payload=None, header=None, secret=SECRET, raw_header=None, raw_payload=None, sig=None):
    h = raw_header if raw_header is not None else b64(json.dumps(header or {"alg": "HS256", "typ": "JWT"}).encode())
    p = raw_payload if raw_payload is not None else b64(json.dumps(
        payload if payload is not None else {"sub": "a", "aud": "api", "exp": NOW + 60}).encode())
    s = sig if sig is not None else b64(hmac.new(secret, f"{h}.{p}".encode(), hashlib.sha256).digest())
    return f"{h}.{p}.{s}"


def ok(token, **kw):
    return verify_jwt(token, SECRET, now=kw.pop("now", NOW), audience=kw.pop("audience", "api"), **kw)


def bad(token, **kw):
    with pytest.raises(InvalidToken):
        ok(token, **kw)


def test_valid():
    assert ok(make())["sub"] == "a"


def test_valid_no_typ():
    assert ok(make(header={"alg": "HS256"}))["sub"] == "a"


def test_wrong_secret():
    bad(make(secret=b"other"))


def test_alg_none():
    bad(make(header={"alg": "none"}, sig=""))


@pytest.mark.parametrize("alg", ["hs256", "HS512", "RS256", None])
def test_other_algs(alg):
    bad(make(header={"alg": alg, "typ": "JWT"}))


def test_bad_typ():
    bad(make(header={"alg": "HS256", "typ": "JWS"}))


def test_header_not_object():
    bad(make(raw_header=b64(b'["HS256"]')))


def test_payload_not_object():
    bad(make(raw_payload=b64(b"[1,2]")))


def test_header_not_utf8():
    bad(make(raw_header=b64(b"\xff\xfe\xfd")))


def test_payload_not_json():
    bad(make(raw_payload=b64(b"{not json")))


def test_tampered_payload():
    good = make()
    h, _, s = good.split(".")
    evil = b64(json.dumps({"sub": "admin", "aud": "api", "exp": NOW + 60}).encode())
    bad(f"{h}.{evil}.{s}")


@pytest.mark.parametrize("token", ["", "a.b", "a.b.c.d", "...", None, 123, b"a.b.c"])
def test_shape(token):
    with pytest.raises(InvalidToken):
        verify_jwt(token, SECRET, now=NOW, audience="api")


def test_padding_rejected():
    h, p, s = make().split(".")
    bad(f"{h}=.{p}.{s}")


def test_non_urlsafe_chars_rejected():
    h, p, s = make().split(".")
    bad(f"{h}.{p}.{s[:-1]}+")


def test_exp_missing():
    bad(make(payload={"aud": "api"}))


@pytest.mark.parametrize("exp", [True, str(NOW + 60), float(NOW + 60), None])
def test_exp_types(exp):
    bad(make(payload={"aud": "api", "exp": exp}))


def test_exp_boundary():
    bad(make(payload={"aud": "api", "exp": NOW}))
    assert ok(make(payload={"aud": "api", "exp": NOW + 1}))


def test_exp_leeway():
    token = make(payload={"aud": "api", "exp": NOW - 5})
    bad(token, leeway=5)
    assert ok(token, leeway=6)


def test_nbf_future():
    bad(make(payload={"aud": "api", "exp": NOW + 60, "nbf": NOW + 1}))


def test_nbf_leeway_and_boundary():
    assert ok(make(payload={"aud": "api", "exp": NOW + 60, "nbf": NOW}))
    assert ok(make(payload={"aud": "api", "exp": NOW + 60, "nbf": NOW + 10}), leeway=10)


def test_nbf_bool():
    bad(make(payload={"aud": "api", "exp": NOW + 60, "nbf": False}))


def test_aud_list():
    assert ok(make(payload={"aud": ["web", "api"], "exp": NOW + 60}))
    bad(make(payload={"aud": ["web"], "exp": NOW + 60}))


def test_aud_missing_or_wrong():
    bad(make(payload={"exp": NOW + 60}))
    bad(make(payload={"aud": "web", "exp": NOW + 60}))
    bad(make(payload={"aud": {"api": 1}, "exp": NOW + 60}))


def test_uses_compare_digest():
    assert "compare_digest" in inspect.getsource(solution)
