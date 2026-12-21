ALTER TABLE workers ADD COLUMN tokens_json TEXT CHECK (json_valid(tokens_json));
