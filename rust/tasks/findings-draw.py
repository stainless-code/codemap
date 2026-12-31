"""Draws projects that no rule was made for, before anybody looks at them.

usage: findings-draw.py <candidates.tsv> <out>

The candidates come from the search of GitHub, for TypeScript and for JavaScript:

    gh api "search/repositories?q=language:typescript+stars:>3000+pushed:><date>+archived:false&sort=stars&per_page=100&page=1" \
      --jq '.items[]|[.full_name,.stargazers_count,.size]|@tsv'

A project that our repository names anywhere is out, and so is one below 2 or above 400 MB.
Take them from the top. One with fewer than 50 files of code gives its place to the next.
On 31 December 2026 the seed was 20261231: findings-drawn-2026-12-31.txt. The first ten were read.
"""

import random
import subprocess
import sys

SEED = 20261231
# Not the list of the last draw: whoever wants ten more takes the next ones from there.
PLACES = "rust docs scripts apps/docs src templates .agents ':!rust/tasks/findings-drawn-*'"


def words(pattern: str) -> set[str]:
    command = f"git grep -hoiE '{pattern}' -- {PLACES}"
    found = subprocess.run(command, shell=True, capture_output=True, text=True, errors="replace")
    return set(found.stdout.lower().split("\n"))


def main() -> None:
    candidates, out = sys.argv[1:]
    known = words("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
    names = words("[A-Za-z][A-Za-z0-9_.-]{3,}")
    fresh = set()
    for line in open(candidates):
        project, _stars, size, *_ = line.rstrip("\n").split("\t")
        name = project.split("/")[1].lower()
        if project.lower() not in known and name not in names and 2000 <= int(size) <= 400000:
            fresh.add(project)
    order = sorted(fresh)
    random.Random(SEED).shuffle(order)
    with open(out, "w") as file:
        file.write("\n".join(order) + "\n")


main()
