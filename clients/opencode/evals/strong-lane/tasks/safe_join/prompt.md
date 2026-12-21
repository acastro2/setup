Write a Python 3.12 module that defines `safe_join(base: str, user_path: str) -> pathlib.Path`. It guards file access against path traversal on Linux and macOS.

- `base` is an existing directory, and it may itself be a symlink.
- Return the fully resolved absolute path of `user_path` joined under `base`, with every symlink followed. The target does not need to exist.
- The result must be `base` (resolved) itself, or inside it. If `user_path` escapes in any way (`..`, an absolute path, or a symlink anywhere in the path that points outside `base`), raise `PermissionError`.
- An empty `user_path`, or one that contains a NUL byte, raises `ValueError`.
- A directory whose name only starts with the same characters as `base` (for example `/srv/data2` next to `/srv/data`) is outside `base`.

Standard library only. Reply with the whole module in one ```python code block.
