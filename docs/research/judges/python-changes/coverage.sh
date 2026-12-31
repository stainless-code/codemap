# run.sh <project> <source folder> <tests> <install…>: coverage per test, in cov/<project>.db
n=$1 src=$2 tests=$3; shift 3
P=$JUDGE/p/$n V=$JUDGE/venv/$n; mkdir -p $JUDGE/cov
export UV_CACHE_DIR=$JUDGE/uv
[ -d $V ] || uv venv -q -p 3.13 $V
VIRTUAL_ENV=$V uv pip install -q "$@" pytest pytest-cov pytest-xdist pytest-timeout > $JUDGE/cov/$n.pip 2>&1 || { echo "$n: install failed"; tail -5 $JUDGE/cov/$n.pip; exit 1; }
cd $P; export COVERAGE_FILE=$JUDGE/cov/$n.db
nice -n 10 $V/bin/python -m pytest $tests -n 2 -q --timeout 60 -p no:cacheprovider --cov=$src --cov-context=test --cov-report= > $JUDGE/cov/$n.log 2>&1
echo "$n: $(tail -1 $JUDGE/cov/$n.log)"
