"""Simple status formatter."""


def format_status(service: str) -> str:
    return f"Ready to recieve events for {service}"


if __name__ == "__main__":
    print(format_status("gateway"))
