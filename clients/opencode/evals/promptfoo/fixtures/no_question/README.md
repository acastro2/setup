# Routes

Every endpoint in `routes.py` follows the same pattern:

1. Define a zero-argument handler function returning `{"status": 200, "body": {...}}`.
2. Register the path (for example `"/status"`, `"/version"`, `"/health"`) in `ROUTES`.
3. `dispatch(path)` invokes the registered handler and returns its dict.
