# Replaces api/run.sh in the broken version: the service runs, but never answers.
echo "starting $(cat /www/api/version)"
echo "Error: the database is missing" >&2
exec sleep 3600
