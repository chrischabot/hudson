#!/usr/bin/env python3
import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

ACCOUNT_HELP_PATTERN = re.compile(
    r"limit|eligible|usage|sign_in|signin|session|authoriz|forbidden|not_enabled|account|region|token|scope|access_denied"
)


class Page(HTMLParser):
    def __init__(self, path: Path) -> None:
        super().__init__()
        self.links: list[str] = []
        self.ids: set[str] = set()
        self.sections: dict[str, set[str]] = {}
        self.active_section: str | None = None
        self.feed(path.read_text(encoding="utf-8"))
        self.close()

    def handle_starttag(self, tag: str, pairs: list[tuple[str, str | None]]) -> None:
        attrs = dict(pairs)
        element_id = attrs.get("id")
        if element_id:
            self.ids.add(element_id)
        element_name = attrs.get("name")
        if element_name:
            self.ids.add(element_name)
        if tag == "section" and element_id:
            self.active_section = element_id
            self.sections[self.active_section] = set()
        if tag in ("a", "link"):
            href = attrs.get("href")
            if href:
                self.links.append(href)
                if tag == "a" and self.active_section:
                    self.sections[self.active_section].add(href)
        elif tag in ("script", "img", "source"):
            src = attrs.get("src")
            if src:
                self.links.append(src)

    def handle_endtag(self, tag: str) -> None:
        if tag == "section":
            self.active_section = None


def check_site(site_dir: Path) -> int:
    site = site_dir.resolve()
    if not site.is_dir():
        print(f"Site directory does not exist: {site}", file=sys.stderr)
        return 1
    pages = {path: Page(path) for path in sorted(site.rglob("*.html"))}
    if not pages:
        print("No built pages", file=sys.stderr)
        return 1
    errors: set[str] = set()
    for path, page in pages.items():
        current = "/" + path.relative_to(site).as_posix()
        if current == "/inference/errors/index.html":
            for code, links in page.sections.items():
                if ACCOUNT_HELP_PATTERN.search(code) and "https://help.openai.com/" not in links:
                    errors.add(f"{current}#{code}: missing OpenAI Help Center link")
        for link in page.links:
            if link.startswith(("mailto:", "tel:", "data:", "javascript:")):
                continue
            dest = urlsplit(urljoin(current, link))
            if dest.scheme or dest.netloc:
                continue
            raw_target = (site / unquote(dest.path).lstrip("/")).resolve()
            try:
                raw_target.relative_to(site)
            except ValueError:
                errors.add(f"{current}: escapes site root {link}")
                continue
            target = raw_target / "index.html" if raw_target.is_dir() else raw_target
            if not target.is_file():
                errors.add(f"{current}: missing {link}")
            elif dest.fragment and target in pages and unquote(dest.fragment) not in pages[target].ids:
                errors.add(f"{current}: missing anchor {link}")
    for error in sorted(errors):
        print(error, file=sys.stderr)
    if errors:
        return 1
    print(f"{len(pages)} pages checked")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("Usage: check-links.py <site-directory>", file=sys.stderr)
        return 2
    return check_site(Path(argv[1]))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
