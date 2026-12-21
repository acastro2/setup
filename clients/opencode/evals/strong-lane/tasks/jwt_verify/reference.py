import base64
import hashlib
import hmac
import json
import re

_PART = re.compile(r"[A-Za-z0-9_-]*", re.ASCII)


class InvalidToken(Exception):
    pass


def _b64(part):
    if not _PART.fullmatch(part) or len(part) % 4 == 1:
        raise InvalidToken("bad base64url")
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def _obj(raw):
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise InvalidToken("bad json") from e
    if not isinstance(value, dict):
        raise InvalidToken("not an object")
    return value


def _int(v):
    return type(v) is int


def verify_jwt(token, secret, *, now, audience, leeway=0):
    if not isinstance(token, str):
        raise InvalidToken("not a str")
    parts = token.split(".")
    if len(parts) != 3:
        raise InvalidToken("need 3 parts")
    h, p, s = parts
    header = _obj(_b64(h))
    if header.get("alg") != "HS256" or ("typ" in header and header["typ"] != "JWT"):
        raise InvalidToken("bad header")
    expected = hmac.new(secret, f"{h}.{p}".encode("ascii"), hashlib.sha256).digest()
    if not hmac.compare_digest(expected, _b64(s)):
        raise InvalidToken("bad signature")
    payload = _obj(_b64(p))
    exp = payload.get("exp")
    if not _int(exp) or not now < exp + leeway:
        raise InvalidToken("expired")
    if "nbf" in payload and (not _int(payload["nbf"]) or now < payload["nbf"] - leeway):
        raise InvalidToken("not yet valid")
    aud = payload.get("aud")
    if not (aud == audience if isinstance(aud, str) else isinstance(aud, list) and audience in aud):
        raise InvalidToken("bad audience")
    return payload
