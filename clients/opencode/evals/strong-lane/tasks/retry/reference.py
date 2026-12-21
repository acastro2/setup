def retry(fn, *, attempts, is_retryable, sleep, base=0.1, cap=2.0):
    if type(attempts) is not int or attempts < 1:
        raise ValueError("attempts must be an int >= 1")
    for i in range(attempts):
        try:
            return fn()
        except Exception as e:
            if not is_retryable(e) or i == attempts - 1:
                raise
            sleep(min(cap, base * 2 ** i))
