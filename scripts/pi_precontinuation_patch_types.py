"""Data and hashing shared by the Pi precontinuation patch groups."""


import hashlib
from dataclasses import dataclass


@dataclass(frozen=True)
class FilePatch:
    relative_path: str
    preimage_sha256: str
    old: bytes
    new: bytes
    legacy: tuple[bytes, ...] = ()
    alternate_preimage_sha256: tuple[str, ...] = ()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
