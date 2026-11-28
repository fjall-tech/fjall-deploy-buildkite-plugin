#!/usr/bin/env bash
# Run by the plugin's command hook, through read_agent_secret, and never by a
# step itself. Its code, every line after this header, is the same as fjall's
# .buildkite/steps/agent-secret-run.sh, and a test in fjall holds the 2 to each
# other, so this header may differ from that one.
#
# agent-secret-run.sh <status file> <name> runs `buildkite-agent secret get
# <name>` with the agent's HTTP debug dump off. The value goes to this script's
# stdout untouched. The agent's stderr goes through the filter below as the
# agent writes it, so the file the hook keeps it in never holds a line the
# filter refuses, even when a job is stopped mid read. Once the agent has ended
# by itself, the script writes the agent's exit status to <status file>, when
# that isn't empty, and exits with that status. So a status file that holds a
# number means the status is the agent's, whatever timeout returns. One that
# is missing or holds none means the agent didn't end the read by itself, so
# timeout ended it or it never started, unless this script couldn't write the
# file, which a limit in the hook dates.
#
# The filter passes lines of 3 shapes and no others. They are a levelled line
# at WARN, ERROR or FATAL, as the agent's retry warnings are, a line that
# starts `buildkite-agent: fatal: `, as its refusal does, and, only directly
# after that line, a reason line that starts ` - secret "<name>": ` for the
# very name asked for. The agent's debug dump starts with a DEBUG line and its
# other lines carry no prefix, so none of it passes. Those shapes were read at
# the agent's 4.6.0 and 4.10.1, and the hook's limits say how far that reading
# reaches on the agents the plugin runs on.
set +o xtrace
set -u

# Prints only the lines of stdin of 3 shapes. They are a levelled WARN, ERROR
# or FATAL line, a line that starts `buildkite-agent: fatal: `, and, only
# directly after that line, a reason line for the very name asked for.
agent_secret_filter() {
  local name="$1" line="" after_fatal=""
  local levelled='^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} (WARN|ERROR|FATAL) '
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" == "buildkite-agent: fatal: "* ]]; then
      printf '%s\n' "${line}"
      after_fatal=1
      continue
    fi
    if [[ "${line}" =~ ${levelled} || (-n "${after_fatal}" && "${line}" == " - secret \"${name}\": "*) ]]; then
      printf '%s\n' "${line}"
    fi
    after_fatal=""
  done
}

status_file="${1-}"
name="${2-}"
if ! command -v buildkite-agent >/dev/null; then
  echo "agent-secret-run.sh: buildkite-agent isn't on PATH, so the read didn't start." >&2
  exit 127
fi
exec 3>&1
BUILDKITE_AGENT_DEBUG_HTTP=false buildkite-agent secret get "${name}" 2>&1 >&3 3>&- |
  agent_secret_filter "${name}" 3>&- >&2
status="${PIPESTATUS[0]}"
exec 3>&-
if [[ -n "${status_file}" ]] && ! printf '%s\n' "${status}" >"${status_file}"; then
  echo "agent-secret-run.sh: the agent's exit status couldn't be recorded, so a status timeout also uses reads as timeout's." >&2
fi
exit "${status}"
