"""Inventory CLI."""

import argparse

from config import APP_NAME, DEFAULT_ITEMS


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog=APP_NAME)
    parser.parse_args(argv)
    for item in DEFAULT_ITEMS:
        print(f"{item['name']}: {item['qty']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
