from pathlib import Path


def safe_join(base: str, user_path: str) -> Path:
    if not user_path or "\x00" in user_path:
        raise ValueError("empty path or NUL byte")
    root = Path(base).resolve(strict=True)
    target = (root / user_path).resolve()
    if target != root and not target.is_relative_to(root):
        raise PermissionError(f"{user_path!r} escapes {root}")
    return target
