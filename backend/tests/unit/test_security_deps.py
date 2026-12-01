import tomllib
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]


def _pin(name: str) -> tuple[int, ...]:
    data = tomllib.loads((_ROOT / "pyproject.toml").read_text())
    deps = [
        *data["project"]["dependencies"],
        *data["project"]["optional-dependencies"]["dev"],
    ]
    for dep in deps:
        package, _, version = dep.partition("==")
        if package.split("[", 1)[0].lower() == name.lower():
            return tuple(int(part) for part in version.split("."))
    raise AssertionError(f"{name} is not pinned")


def test_python_pins_are_above_open_dependabot_ranges() -> None:
    assert _pin("pillow") >= (13, 0, 0)
    assert _pin("pillow-heif") >= (1, 9, 0)
    assert _pin("pypdf") >= (7, 2, 0)
    assert _pin("black") >= (26, 10, 1)
