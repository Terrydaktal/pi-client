"""Resolve the Pi client checkout for this Coherence installation."""

from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import stat


def client_source_root(coherence_root):
    coherence_root = Path(coherence_root).resolve(strict=True)
    selected = os.environ.get("COHERENCE_PI_CLIENT_ROOT")
    if selected is None and coherence_root.parts[-2:] == ("launchers", "radiance"):
        selected = str(coherence_root.parents[1])
    if selected is None:
        pointer = coherence_root / ".pi-client-source"
        try:
            fd = os.open(pointer, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            raise ValueError(
                "Pi client checkout is required. Set COHERENCE_PI_CLIENT_ROOT to its absolute path "
                f"or record that path in {pointer}"
            ) from None
        else:
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(fd)
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_mode & 0o022
                    or info.st_uid != os.getuid()
                    or info.st_uid != coherence_root.stat().st_uid
                ):
                    raise ValueError(f"unsafe Pi client source pointer: {pointer}")
                data = source.read(4097)
                if len(data) > 4096:
                    raise ValueError(f"Pi client source pointer is too long: {pointer}")
                selected = os.fsdecode(data.removesuffix(b"\n"))

    if not Path(selected).is_absolute() or any(char in selected for char in "\r\n\0"):
        raise ValueError("Pi client source must be one absolute directory path")
    root = Path(selected).resolve(strict=True)
    if root == coherence_root:
        raise ValueError("Pi client source must be a separate checkout from Coherence")
    if any(char in str(root) for char in "\r\n"):
        raise ValueError("physical Pi client source path must fit on one line")
    manifest = root / "integrations/pi/client-manifest.json"
    if manifest.resolve() != manifest or not manifest.is_file():
        raise ValueError(f"missing or linked Pi client manifest under {root}")
    return root


def load_client_module(root, name):
    source = root / "scripts" / (name + ".py")
    if source.resolve() != source or not source.is_file():
        raise ValueError(f"missing or linked Pi client helper: {source}")
    spec = spec_from_file_location(name, source)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
