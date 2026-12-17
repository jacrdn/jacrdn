"""Engine exceptions.

EngineInputError  -> the request is malformed (API: 400 bad_request)
DigitizeError     -> the input is valid but nothing stitchable came out (API: 422 cannot_digitize)
"""


class EngineInputError(ValueError):
    pass


class DigitizeError(RuntimeError):
    def __init__(self, message, report=None):
        super().__init__(message)
        self.report = report or {}
