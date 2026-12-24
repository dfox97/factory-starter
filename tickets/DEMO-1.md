# Add a --json option to the list command

`./factory list` prints a table for people. Scripts need something easier to read.

- `./factory list --json` prints the runs as a JSON array and nothing else.
- Each entry has the run ID, ticket key, title, status, URL and last update time.
- With no runs, it prints `[]`.
- Without the option, the output stays as it is now.
