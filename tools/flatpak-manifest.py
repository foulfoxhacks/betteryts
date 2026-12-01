"""Render the BetterYTS Stream Flatpak manifest for one release.

    python -I tools/flatpak-manifest.py VERSION DEB_SHA256 [--local PATH] > manifest.yml
    python -I tools/flatpak-manifest.py --self-test

By default the .deb comes from the published GitHub release; --local uses a file next to the
manifest (the release workflow test-builds that way before the release exists).
"""
import pathlib
import re
import sys

TEMPLATE = pathlib.Path(__file__).resolve().parent.parent / "apps/stream-desktop/flatpak/dev.foulfoxhacks.betteryts.stream.yml.in"
URL = "https://github.com/foulfoxhacks/betteryts/releases/download/stream-desktop-v{v}/BetterYTS.Stream_{v}_amd64.deb"


def render(version, sha256, local=None):
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("version must be X.Y.Z")
    if not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise ValueError("sha256 must be 64 lowercase hex characters")
    if local is not None and not re.fullmatch(r"[A-Za-z0-9._/-]+", local):
        raise ValueError("local path has unexpected characters")
    source = f"type: file\n        path: {local}" if local else f"type: file\n        url: {URL.format(v=version)}"
    out = TEMPLATE.read_text(encoding="utf-8")
    out = out.replace("@SOURCE@", source).replace("@SHA256@", sha256).replace("@VERSION@", version)
    if re.search(r"@[A-Z0-9]+@", out):
        raise ValueError("unfilled template field")
    return out


def self_test():
    sha = "a" * 64
    m = render("0.5.0", sha)
    assert "url: https://github.com/foulfoxhacks/betteryts/releases/download/stream-desktop-v0.5.0/BetterYTS.Stream_0.5.0_amd64.deb" in m
    assert f"sha256: {sha}" in m and '<release version="0.5.0"/>' in m
    assert not re.search(r"@[A-Z0-9]+@", m)
    assert "path: out/x.deb" in render("0.5.0", sha, "out/x.deb")
    for bad in (("0.5", sha), ("0.5.0", "XYZ"), ("0.5.0", sha, "a b")):
        try:
            render(*bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad}")
    print("flatpak-manifest self-test: OK")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args == ["--self-test"]:
        self_test()
    elif len(args) in (2, 4) and (len(args) == 2 or args[2] == "--local"):
        sys.stdout.write(render(args[0], args[1], args[3] if len(args) == 4 else None))
    else:
        sys.exit(__doc__)
