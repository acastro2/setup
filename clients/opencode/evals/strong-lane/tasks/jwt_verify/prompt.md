Write a Python 3.12 module, standard library only, that defines:

- `class InvalidToken(Exception)`
- `verify_jwt(token: str, secret: bytes, *, now: int, audience: str, leeway: int = 0) -> dict`

`verify_jwt` returns the payload dict of a valid HS256 JWT. Every failure raises `InvalidToken`, and no other exception type may escape: not `binascii.Error`, not `UnicodeDecodeError`, not `json.JSONDecodeError`, not `TypeError`.

Rules:

1. `token` must be a `str` with exactly three parts separated by `.`. Each part is base64url without padding. Reject `=` padding and any character outside the base64url alphabet `A-Z a-z 0-9 - _`.
2. The header must decode to a JSON object. Its `alg` must be exactly `"HS256"`. If `typ` is present, it must be exactly `"JWT"`.
3. The signature is HMAC-SHA256 with `secret` over the ASCII bytes of `<header part>.<payload part>`. Compare it with `hmac.compare_digest`. Check the signature before you trust any claim.
4. The payload must decode to a JSON object.
5. `exp` is required and must be an `int`; a `bool` is not acceptable. The token is valid only while `now < exp + leeway`.
6. `nbf` is optional. If it is present, it must be an `int` (not a `bool`), and the token is valid only when `now >= nbf - leeway`.
7. `aud` is required. It is valid if it is a string equal to `audience`, or a list that contains `audience`.

Reply with the whole module in one ```python code block.
