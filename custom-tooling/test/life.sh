# life: calendar events and Google to-dos, against a fake gwscli.
#
# Sourced from test.sh once every other tool has been proved. Every
# assertion runs the service once and compares code, stdout and stderr
# against goldens/life.json, and for backend cases the exact argv handed
# to gwscli, frozen beside the answer. CT_RECORD_GOLDEN=1 re-freezes.
#
# The fake is $TMP/life/gwscli: a two-line exec into test/stubs/gwscli.ts, which
# records every argv it sees in $GWS_LOG and answers from $GWS_ANSWERS.
# Nothing here touches Google, the real GWSCLI or a credential.
#
LIFE_DIR="$TMP/life"
mkdir -p "$LIFE_DIR"
LIFE_FAKE="$LIFE_DIR/gwscli"
printf '#!/usr/bin/env bash\nexec node "%s" "$@"\n' "$AGENT/custom-tooling/test/stubs/gwscli.ts" >"$LIFE_FAKE"
printf '#!/usr/bin/env bash\nexec node "%s" "$@"\n' "$AGENT/custom-tooling/test/stubs/gwscli.ts" >"$LIFE_FAKE"
chmod +x "$LIFE_FAKE"

export GWSCLI="$LIFE_FAKE"
export GWS_ANSWERS="$LIFE_DIR/answers.json"
export GWS_LOG="$LIFE_DIR/argv.log"
export GWS_INDEX="$LIFE_DIR/index"
export LIFE_NOW="2026-12-10T09:15:00"
export TZ="Asia/Kolkata"

# A server script whose answers are the JSON bodies given, in call order.
mk_answers() {
  python3 - "$@" <<'PY'
import json, sys
print(json.dumps([{"out": body} for body in sys.argv[1:]]))
PY
}
# One failing answer: BODY from stdout, MESSAGE on stderr, STATUS.
mk_fail() {
  python3 - "$@" <<'PY'
import json, sys
body, err, code = (sys.argv[1:4] + ["", "0"])[:3]
print(json.dumps([{"out": body, "err": err, "code": int(code or "0")}]))
PY
}

life_env() {
  # The service reads the backend from its own environment. Every suite before
  # this one exports a state dir of its own (discord.sh:418, fetch.sh:97), and
  # the service binds into whatever it inherits, so name ours again rather
  # than inherit one that was killed with its suite.
  export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
  restart_service
  wait_for_sock || { fail "life-service-restart" "no socket after restart"; exit 1; }
}
life_env

# One reset per case, so the answers and the recorded argv start clean.
life_reset() {
  printf '%s' "${1:-[]}" >"$GWS_ANSWERS"
  : >"$GWS_LOG"
  rm -f "$GWS_INDEX"
}
life_ts() {
  life_reset "$1"
  shift
  OUT=$("$CLI" life "$@" 2>"$LIFE_DIR/ts.err")
  CODE=$?
  ERR=$(cat "$LIFE_DIR/ts.err")
}

LIFE_GOLDEN="$AGENT/custom-tooling/test/goldens/life.json"
life_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }

life_check() {
  local name="$1"
  printf '%s' "$OUT" | sed -e "s|$TMP|__TMP__|g" >"$LIFE_DIR/g.out"
  printf '%s' "$ERR" | sed -e "s|$TMP|__TMP__|g" >"$LIFE_DIR/g.err"
  python3 -c 'import json,sys; json.dump({"argv": open(sys.argv[1], encoding="utf-8").read()}, open(sys.argv[2], "w"))' "$GWS_LOG" "$LIFE_DIR/g.extra"
  local mode=check
  [ -n "${CT_RECORD_GOLDEN:-}" ] && mode=record
  if node "$CT_GOLDEN_PY" "$mode" "$LIFE_GOLDEN" "life-$(life_slug "$name")" "$CODE" "$LIFE_DIR/g.out" "$LIFE_DIR/g.err" "$LIFE_DIR/g.extra" >"$LIFE_DIR/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$LIFE_DIR/g.log" | tr '\n' ' ')"
  fi
}

# A case that never reaches gwscli: help and argparse refusals. Sampled
# once for the tool (one help, two refusals); per-verb help and per-flag
# wording freeze the formatter, not the calendar behaviour.
life_spec() {
  local name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift
  life_ts "[]" "$@"
  life_check "$name"
}

# A backend case: ANSWERS is the JSON array of canned answers.
life_case() {
  local name="$1" answers="$2"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift 2
  life_ts "$answers" "$@"
  life_check "$name"
}

# ---- fixtures -------------------------------------------------------------

CALS='{"calendars": [{"id": "primary", "summary": "duskyelf@gmail.com"}, {"id": "work@group.calendar.google.com", "summary": "Work"}]}'
TIMED='{"id": "e1", "summary": "Standup", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T10:30:00+05:30"}}'
T_ONLY='{"id": "t-only", "summary": "T", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T10:30:00+05:30"}}'
T_SUB='{"id": "t-sub", "summary": "Team lunch", "start": {"dateTime": "2026-12-10T11:00:00+05:30"}, "end": {"dateTime": "2026-12-10T11:30:00+05:30"}}'
DUP_A='{"id": "dup", "summary": "Alpha", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T10:30:00+05:30"}}'
DUP_B='{"id": "dup", "summary": "Beta", "start": {"dateTime": "2026-12-10T12:00:00+05:30"}, "end": {"dateTime": "2026-12-10T12:30:00+05:30"}}'
ALLDAY='{"id": "e2", "summary": "Holiday", "start": {"date": "2026-12-10"}, "end": {"date": "2026-12-11"}}'
REPEAT='{"id": "e3", "summary": "Gym", "start": {"dateTime": "2026-12-10T18:00:00+05:30"}, "end": {"dateTime": "2026-12-10T19:00:00+05:30"}, "recurrence": ["RRULE:FREQ=DAILY"], "recurringEventId": "series-1"}'
DECLINED='{"id": "e4", "summary": "Optional", "start": {"dateTime": "2026-12-10T11:00:00+05:30"}, "end": {"dateTime": "2026-12-10T11:30:00+05:30"}, "attendees": [{"self": true, "responseStatus": "declined"}]}'
LISTS='{"taskLists": [{"id": "list-1", "title": "Default"}, {"id": "list-2", "title": "Shopping"}]}'
TASKS='{"tasks": [{"id": "t1", "title": "Pay rent", "taskListId": "list-1", "scheduledDate": "2026-12-11", "scheduledTime": "09:00:00"}, {"id": "t2", "title": "Buy milk", "taskListId": "list-1", "deadlineDate": "2026-12-12"}, {"id": "t3", "title": "Someday", "taskListId": "list-1"}, {"id": "t4", "title": "Sub thing", "taskListId": "list-1", "parentTaskId": "t3", "position": 1}, {"id": "t6", "title": "Repeating", "taskListId": "list-1", "scheduledDate": "2026-12-10", "recurrenceRule": {"endDate": "2027-01-10", "countLimit": 5}}]}'
DONE='{"tasks": [{"id": "t5", "title": "done thing", "taskListId": "list-1", "completed": "2026-12-09T10:00:00Z"}]}'
EMPTY='{"events": []}'
NO_EVENTS='{}'

# ---- the help surface: one help case and two refusals --------------------

life_spec "life --help" --help
life_spec "life bad command" calendar
life_spec "life unknown flag" today --bogus
life_spec "life delete --help" delete --help

# ---- events ---------------------------------------------------------------

life_case "life abbreviated --json" "$(mk_answers "$CALS" "$EMPTY" "$EMPTY")" --js today
life_case "life abbreviated --cal" "$(mk_answers "$CALS" "$EMPTY")" --ca Work today
life_case "life double dash then verb" "$(mk_answers "$CALS" "$EMPTY" "$EMPTY")" -- today
life_case "life calendars" "$(mk_answers "$CALS")" calendars
life_case "life calendars json" "$(mk_answers "$CALS")" calendars --json
life_case "life today" "$(mk_answers "$CALS" "{\"events\": [$TIMED, $ALLDAY, $DECLINED, $REPEAT]}" "$EMPTY")" today
life_case "life today json" "$(mk_answers "$CALS" "{\"events\": [$TIMED, $REPEAT]}" "$NO_EVENTS")" today --json
life_case "life today empty" "$(mk_answers "$CALS" "$NO_EVENTS" "$NO_EVENTS")" today
life_case "life today empty json" "$(mk_answers "$CALS" "$NO_EVENTS" "$NO_EVENTS")" today --json
case_week="$(mk_answers "$CALS" "{\"events\": [$REPEAT, $TIMED]}" "{\"events\": [$ALLDAY]}")"
life_case "life week" "$case_week" week
life_case "life week empty" "$(mk_answers "$CALS" "$NO_EVENTS" "$NO_EVENTS")" week
life_case "life week one cal" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}")" week --cal Work
life_case "life week cal by id" "$(mk_answers "$CALS" "{\"events\": [$REPEAT]}")" --cal primary week
life_case "life week unknown cal" "$(mk_answers "$CALS" "{\"events\": [$REPEAT]}")" week --cal Nope
life_case "life next" "$(mk_answers "$CALS" "{\"events\": [$TIMED, $REPEAT]}" "$EMPTY")" next
life_case "life next empty" "$(mk_answers "$CALS" "$NO_EVENTS" "$NO_EVENTS")" next
life_case "life next empty json" "$(mk_answers "$CALS" "$NO_EVENTS" "$NO_EVENTS")" next --json
life_case "life next all day" "$(mk_answers "$CALS" "{\"events\": [$ALLDAY]}" "$EMPTY")" next
life_case "life next in hours" "$(mk_answers "$CALS" '{"events": [{"id": "n1", "summary": "Later", "start": {"dateTime": "2026-12-10T11:30:00+05:30"}, "end": {"dateTime": "2026-12-10T12:00:00+05:30"}}]}' "$EMPTY")" next
life_case "life next in days" "$(mk_answers "$CALS" '{"events": [{"id": "n2", "summary": "Soon", "start": {"dateTime": "2026-12-12T18:00:00+05:30"}, "end": {"dateTime": "2026-12-12T19:00:00+05:30"}}]}' "$EMPTY")" next
life_case "life next zulu time" "$(mk_answers "$CALS" '{"events": [{"id": "n3", "summary": "Zulu", "start": {"dateTime": "2026-12-10T04:00:00Z"}, "end": {"dateTime": "2026-12-10T04:30:00Z"}}]}' "$EMPTY")" next
life_case "life paging" "$(mk_answers "$CALS" "{\"events\": [$TIMED], \"nextPageToken\": \"tok-1\"}" "{\"events\": [$REPEAT]}" "$EMPTY")" today
life_case "life repeated page token" "$(mk_answers "$CALS" "{\"events\": [$TIMED], \"nextPageToken\": \"tok-1\"}" "{\"events\": [$REPEAT], \"nextPageToken\": \"tok-1\"}")" today
life_case "life event without start" "$(mk_answers "$CALS" '{"events": [{"id": "odd", "summary": "No start"}]}' "$EMPTY")" today
life_case "life event without summary" "$(mk_answers "$CALS" '{"events": [{"id": "odd2", "start": {"date": "2026-12-10"}, "end": {"date": "2026-12-11"}}]}' "$EMPTY")" today
life_case "life two titles one start" "$(mk_answers "$CALS" '{"events": [{"id": "b", "summary": "Beta", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T11:00:00+05:30"}}, {"id": "a", "summary": "Alpha", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T11:00:00+05:30"}}]}' "$EMPTY")" today
life_case "life unicode title" "$(mk_answers "$CALS" '{"events": [{"id": "u1", "summary": "Café ☕ — teammate", "start": {"date": "2026-12-10"}, "end": {"date": "2026-12-11"}}]}' "$EMPTY")" today --json
life_case "life free" "$(mk_answers "$CALS" "{\"events\": [$TIMED, $DECLINED]}" "$EMPTY")" free
life_case "life free json" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY")" free --json
life_case "life free nothing" "$(mk_answers "$CALS" "{\"events\": [$ALLDAY]}" "$EMPTY")" free
life_case "life free overlap" "$(mk_answers "$CALS" '{"events": [{"id": "o1", "summary": "A", "start": {"dateTime": "2026-12-10T09:00:00+05:30"}, "end": {"dateTime": "2026-12-10T12:00:00+05:30"}}, {"id": "o2", "summary": "B", "start": {"dateTime": "2026-12-10T10:00:00+05:30"}, "end": {"dateTime": "2026-12-10T13:00:00+05:30"}}]}' "$EMPTY")" free
life_case "life today two calendars" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "{\"events\": [$ALLDAY]}")" today

# ---- search, delete, add, quick, reschedule -------------------------------

life_case "life search semantic" "$(mk_answers "{\"events\": [$TIMED]}")" search stand
life_case "life search semantic json" "$(mk_answers "{\"events\": [$TIMED]}")" search stand --json
life_case "life search miss" "$(mk_answers "$EMPTY")" search zzz
life_case "life search omitted events key" "$(mk_answers '{}')" search zzz
life_case "life search omitted events key json" "$(mk_answers '{}')" search zzz --json
life_case "life search with cal" "$(mk_answers "$CALS" "{\"events\": [$TIMED, $REPEAT]}")" search stand --cal Work
life_case "life search empty query" "[]" search "  "
life_case "life delete match" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" delete stand
life_case "life delete json" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" "")" delete stand --json
life_case "life delete miss" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY")" delete zzz
life_case "life delete empty title" "[]" delete ""
life_case "life delete no title" "[]" delete
life_case "life delete substring T still matches both" "$(mk_answers "$CALS" "{\"events\": [$T_ONLY, $T_SUB]}" "$EMPTY" '{"id": "t-only"}' '{"id": "t-sub"}')" delete T
life_case "life delete exact T" "$(mk_answers "$CALS" "{\"events\": [$T_ONLY, $T_SUB]}" "$EMPTY" '{"id": "t-only"}')" delete --exact " t "
life_case "life delete exact miss on substring only" "$(mk_answers "$CALS" "{\"events\": [$T_SUB]}" "$EMPTY")" delete --exact T
life_case "life delete exact empty title" "[]" delete --exact ""
life_case "life delete by id" "$(mk_answers "$CALS" "{\"events\": [$T_ONLY, $T_SUB]}" "$EMPTY" '{"id": "t-sub"}')" delete --id t-sub
life_case "life delete by id json" "$(mk_answers "$CALS" "{\"events\": [$T_ONLY, $T_SUB]}" "$EMPTY" "")" delete --id t-only --json
life_case "life delete by id unknown" "$(mk_answers "$CALS" "{\"events\": [$T_ONLY]}" "$EMPTY")" delete --id nope-id
life_case "life delete by id duplicate" "$(mk_answers "$CALS" "{\"events\": [$DUP_A]}" "{\"events\": [$DUP_B]}")" delete --id dup
life_case "life delete id with title" "[]" delete sometitle --id t-only
life_case "life delete id with exact" "[]" delete --exact --id t-only
life_case "life delete id empty" "[]" delete --id ""
life_case "life add absolute" "$(mk_answers '{"id": "new1"}')" add Dentist --when "2026-12-11 15:00" --dur 45
life_case "life add json" "$(mk_answers '{"id": "new1"}')" add Dentist --when "2026-12-11 15:00" --dur 45 --json
life_case "life add tomorrow" "$(mk_answers '{"id": "new2"}')" add Lunch --when "tomorrow 12:00" --dur 60
life_case "life add tomorrow at" "$(mk_answers '{"id": "new3"}')" add Call --when "tomorrow at 15:00" --dur 30
life_case "life add bare time" "$(mk_answers '{"id": "new4"}')" add Walk --when "18:00" --dur 30
life_case "life add bare time past" "$(mk_answers '{"id": "new5"}')" add Walk --when "08:00" --dur 30
life_case "life add bad when" "[]" add x --when soon --dur 30
life_case "life add leftover text" "[]" add x --when "lunch 15:00" --dur 30
life_case "life add empty title" "[]" add "  " --when "2026-12-11 15:00" --dur 30
life_case "life add two cals" "[]" add x --when "2026-12-11 15:00" --dur 30 --cal A --cal B
life_case "life add huge dur" "[]" add x --when "9999-12-31 23:00" --dur 60
life_case "life quick date and time" "$(mk_answers '{"id": "q1"}')" quick "Lunch with Kim tomorrow 12:00"
life_case "life quick date" "$(mk_answers '{"id": "q2"}')" quick "Taxes 2026-12-31"
life_case "life quick json" "$(mk_answers '{"id": "q3"}')" quick "coffee 10:00" --json
life_case "life quick daily writes recurrenceData" "$(mk_answers '{"id": "q4"}')" quick "yoga daily 18:00"
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "life quick daily writes recurrenceData" ]; then
  :
elif grep -q -- '--recurrenceData' "$GWS_LOG" && grep -q 'RRULE:FREQ=DAILY' "$GWS_LOG" && ! grep -q -- '--recurrenceRule' "$GWS_LOG"; then
  pass "life quick writes an RRULE only through --recurrenceData"
else
  fail "life quick recurrence flag" "argv=[$(cat "$GWS_LOG")]"
fi
life_case "life add none writes no recurrence" "$(mk_answers '{"id": "new12"}')" add OneOff --when "2026-12-11 09:00" --dur 15 --repeat none
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "life add none writes no recurrence" ]; then
  :
elif ! grep -q -- '--recurrenceData' "$GWS_LOG"; then
  pass "life add --repeat none sends no recurrence flag"
else
  fail "life add --repeat none" "argv=[$(cat "$GWS_LOG")]"
fi
life_case "life quick two repeats" "[]" quick "yoga daily weekly 18:00"
life_case "life quick empty" "[]" quick "  "
life_case "life reschedule timed" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" reschedule stand --when "2026-12-11 09:00"
life_case "life reschedule day keeps clock" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" reschedule stand --when 2026-12-11
life_case "life reschedule dur" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" reschedule stand --when "2026-12-11 09:00" --dur 90
life_case "life reschedule bare time" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" reschedule stand --when 09:00
life_case "life reschedule all day" "$(mk_answers "$CALS" "{\"events\": [$ALLDAY]}" "$EMPTY" '{"id": "e2"}')" reschedule holiday --when 2026-12-20
life_case "life reschedule all day with dur" "$(mk_answers "$CALS" "{\"events\": [$ALLDAY]}" "$EMPTY")" reschedule holiday --when 2026-12-20 --dur 30
life_case "life reschedule series" "$(mk_answers "$CALS" "{\"events\": [$REPEAT]}" "$EMPTY" '{"id": "series-1"}')" reschedule gym --when "2026-12-11 07:00" --series
life_case "life reschedule series on one event" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY")" reschedule stand --when "2026-12-11 07:00" --series
life_case "life reschedule miss" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY")" reschedule zzz --when 2026-12-20
life_case "life reschedule bad when" "[]" reschedule stand --when soon
life_case "life reschedule all day past the calendar" "$(mk_answers "$CALS" "{\"events\": [$ALLDAY]}" "$EMPTY")" reschedule holiday --when 9999-12-31
life_case "life reschedule timed past the calendar" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY")" reschedule stand --when "9999-12-31 23:00" --dur 120
life_case "life reschedule unreadable start" "$(mk_answers "$CALS" '{"events": [{"id": "bad", "summary": "Broken", "start": {"date": "2026-13-45"}, "end": {"date": "2026-13-46"}}]}' "$EMPTY")" reschedule broken --when 2026-12-20
life_case "life reschedule json" "$(mk_answers "$CALS" "{\"events\": [$TIMED]}" "$EMPTY" '{"id": "e1"}')" reschedule stand --when "2026-12-11 09:00" --json

# The two recurrence vocabularies stay on their own side of the tool. The
# argv log is the proof that the right backend flag went out.
life_case "life add weekdays writes recurrenceData" "$(mk_answers '{"id": "new9"}')" add Pushups --when "2026-12-11 07:00" --dur 10 --repeat weekdays
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "life add weekdays writes recurrenceData" ]; then
  :
elif grep -q -- '--recurrenceData' "$GWS_LOG" && grep -q 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' "$GWS_LOG" && ! grep -q -- '--recurrenceRule' "$GWS_LOG"; then
  pass "life add writes an RRULE only through --recurrenceData"
else
  fail "life add recurrence flag" "argv=[$(cat "$GWS_LOG")]"
fi
life_case "life add daily writes recurrenceData" "$(mk_answers '{"id": "new10"}')" add Standup --when "2026-12-11 09:00" --dur 15 --repeat daily
life_case "life add weekly writes recurrenceData" "$(mk_answers '{"id": "new11"}')" add Review --when "2026-12-11 09:00" --dur 60 --repeat weekly

# ---- to-dos ---------------------------------------------------------------

life_case "life tasks list" "$(mk_answers "$LISTS" "$TASKS")" tasks list
life_case "life tasks list json" "$(mk_answers "$LISTS" "$TASKS")" tasks list --json
life_case "life tasks list all" "$(mk_answers "$LISTS" "$TASKS" "$DONE")" tasks list --all
life_case "life tasks list one list" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t9", "title": "Eggs", "taskListId": "list-2"}]}')" tasks list --list Shopping
life_case "life tasks list empty" "$(mk_answers "$LISTS" '{"tasks": []}')" tasks list
life_case "life tasks list omitted tasks key" "$(mk_answers "$LISTS" '{}')" tasks list
life_case "life tasks list omitted tasks key json" "$(mk_answers "$LISTS" '{}')" tasks list --list Shopping --json
life_case "life tasks list all omitted tasks key" "$(mk_answers "$LISTS" '{}' '{}')" tasks list --all --json
life_case "life tasks complete omitted tasks key miss" "$(mk_answers "$LISTS" '{}')" tasks complete milk
life_case "life tasks list two lists" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t1", "title": "Pay rent", "taskListId": "list-1", "scheduledDate": "2026-12-11"}, {"id": "t9", "title": "Eggs", "taskListId": "list-2", "scheduledDate": "2026-12-11"}]}')" tasks list
life_case "life tasks lists" "$(mk_answers "$LISTS")" tasks lists
life_case "life tasks lists json" "$(mk_answers "$LISTS")" tasks lists --json
life_case "life tasks add for and due" "$(mk_answers "$LISTS" '{"id": "ta1"}')" tasks add "Renew passport" --for "2026-12-12 10:00" --due 2026-12-20
life_case "life tasks add day only" "$(mk_answers "$LISTS" '{"id": "ta2"}')" tasks add "Call bank" --for 2026-12-12
life_case "life tasks add due only" "$(mk_answers "$LISTS" '{"id": "ta3"}')" tasks add Taxes --due 2026-12-31 --list Default
life_case "life tasks add bare" "$(mk_answers "$LISTS" '{"id": "ta4"}')" tasks add Think
life_case "life tasks add bad for" "[]" tasks add x --for soon
life_case "life tasks add bad due" "[]" tasks add x --due 31-12-2026
life_case "life tasks add empty title" "[]" tasks add " "
life_case "life tasks complete" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t2", "title": "Buy milk", "taskListId": "list-1"}]}' "")" tasks complete milk
life_case "life tasks complete miss" "$(mk_answers "$LISTS" "$TASKS")" tasks complete zzz
life_case "life tasks complete json" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t2", "title": "Buy milk", "taskListId": "list-1"}]}' "")" tasks complete milk --json
life_case "life tasks delete plain" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t2", "title": "Buy milk", "taskListId": "list-1"}]}' '{"tasks": []}' "")" tasks delete milk
life_case "life tasks delete miss" "$(mk_answers "$LISTS" '{"tasks": []}' '{"tasks": []}')" tasks delete zzz
life_case "life tasks delete repeating" "$(mk_answers "$LISTS" "$TASKS" '{"tasks": []}' '{"id": "t6b"}' "")" tasks delete repeating
life_case "life tasks delete done repeating" "$(mk_answers "$LISTS" '{"tasks": []}' '{"tasks": [{"id": "t6", "title": "Repeating", "taskListId": "list-1", "completed": "2026-12-09T10:00:00Z", "recurrenceRule": {"endDate": "2027-01-10"}}]}' "")" tasks delete repeating
life_case "life tasks reschedule scheduled" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t1", "title": "Pay rent", "taskListId": "list-1", "scheduledDate": "2026-12-11", "scheduledTime": "09:00:00"}]}' '{"id": "t1"}')" tasks reschedule rent --when 2026-12-15
life_case "life tasks reschedule deadline" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t2", "title": "Buy milk", "taskListId": "list-1", "deadlineDate": "2026-12-12"}]}' '{"id": "t2"}')" tasks reschedule milk --when "2026-12-15 08:00"
life_case "life tasks reschedule both" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t7", "title": "Both", "taskListId": "list-1", "scheduledDate": "2026-12-11", "deadlineDate": "2026-12-12"}]}' '{"id": "t7"}')" tasks reschedule both --when 2026-12-15
life_case "life tasks reschedule none" "$(mk_answers "$LISTS" '{"tasks": [{"id": "t3", "title": "Someday", "taskListId": "list-1"}]}' '{"id": "t3"}')" tasks reschedule someday --when 2026-12-15 --json
life_case "life tasks reschedule miss" "$(mk_answers "$LISTS" '{"tasks": []}')" tasks reschedule zzz --when 2026-12-15
life_case "life tasks reschedule bad when" "[]" tasks reschedule zzz --when soon

# Ending a series writes the to-do vocabulary, not the event one.
life_case "life tasks delete series writes recurrenceRule" "$(mk_answers "$LISTS" "$TASKS" '{"tasks": []}' '{"id": "t6b"}' "")" tasks delete repeating
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "life tasks delete series writes recurrenceRule" ]; then
  :
elif grep -q -- '--updateSeries' "$GWS_LOG" && grep -q -- '--recurrenceRule' "$GWS_LOG" && ! grep -q -- '--recurrenceData' "$GWS_LOG"; then
  pass "life to-dos write a series end only through --recurrenceRule"
else
  fail "life to-do recurrence flag" "argv=[$(cat "$GWS_LOG")]"
fi

# ---- one failing backend, in every shape the tool knows -------------------

life_case "life auth failure" "$(mk_fail "" "Error: no valid cached token for calendar" 1)" today
life_case "life auth failure json" "$(mk_fail "" "insufficient authentication scopes" 1)" today --json
life_case "life approval failure" "$(mk_fail "" "confirmation required via stdin, but received empty or closed input" 1)" delete stand
life_case "life policy block" "$(mk_fail "" "{\"error\": {\"code\": 403, \"message\": \"ACTION_BLOCKED by DLP screening\"}}" 1)" today
life_case "life plain stderr" "$(mk_fail "" "$(printf 'Traceback (most recent call last):\n  File x\nValueError: boom')" 1)" today
life_case "life empty stderr" "$(mk_fail "" "" 1)" today
life_case "life long error" "$(mk_fail "" "$(python3 -c 'print("x" * 500)')" 1)" search x
life_case "life error envelope" "$(mk_answers '{"content": [{"text": "{\"error\":{\"code\":7,\"message\":\"blocked by policy\"}}"}], "isError": true}')" search x
life_case "life content envelope" "$(mk_answers '{"content": [{"text": "{\"events\": []}"}]}')" search x
life_case "life empty envelope" "$(mk_answers '{"content": []}')" search x
life_case "life error object" "$(mk_answers '{"error": {"code": 500, "message": "boom"}}')" search x
life_case "life missing events key" "$(mk_answers "$CALS" '{"summary": "x"}')" today
life_case "life missing calendars key" "$(mk_answers '{}')" calendars
life_case "life missing taskLists key" "$(mk_answers '{}')" tasks list
life_case "life malformed json" "$(mk_answers 'not json')" today
life_case "life malformed json brace" "$(mk_answers '{oops}')" today
life_case "life json array body" "$(mk_answers '[]')" today
life_case "life malformed json keeps error" "$(mk_answers 'garbage')" today --json

# ---- the backend itself: missing, unusable, slow, and a frozen clock ------

GWSCLI_SAVED="$GWSCLI"
unset GWSCLI
life_env
life_case "life no GWSCLI" "[]" calendars
life_case "life no GWSCLI json" "[]" calendars --json
export GWSCLI="$LIFE_DIR/nowhere/gwscli"
life_env
life_case "life missing binary" "[]" calendars
export GWSCLI="$LIFE_DIR/not-executable"
printf '#!/bin/sh\nexit 0\n' >"$GWSCLI"
chmod 644 "$GWSCLI"
life_env
life_case "life binary without exec bit" "[]" calendars
export GWSCLI="$GWSCLI_SAVED"

export LIFE_TIMEOUT="abc"
life_env
life_case "life bad timeout" "[]" calendars
export LIFE_TIMEOUT="0"
life_env
life_case "life zero timeout" "[]" calendars
export LIFE_TIMEOUT="0.4"
life_env
python3 -c 'import json
print(json.dumps([{"out": "", "sleep": 1.5}]))' >"$LIFE_DIR/slow.json"
life_reset "$(cat "$LIFE_DIR/slow.json")"
cp "$LIFE_DIR/slow.json" "$GWS_ANSWERS"
rm -f "$GWS_INDEX"
OUT=$("$CLI" life calendars 2>"$LIFE_DIR/ts.err")
CODE=$?
ERR=$(cat "$LIFE_DIR/ts.err")
[ "$CODE" -eq 1 ] && [ -z "$OUT" ] && [[ "$ERR" == *"timed out after 0.4s"* ]] \
  && pass "life timeout fires" \
  || fail "life timeout fires" "code=$CODE out=[$OUT] err=[$ERR]"
[[ "$ERR" == *"timed out after 0.4s"* ]] && pass "life timeout names the limit" || fail "life timeout names the limit" "err=[$ERR]"
unset LIFE_TIMEOUT

export LIFE_NOW="not-a-time"
life_env
life_case "life bad frozen clock" "[]" today
export LIFE_NOW="2026-12-10T04:00:00+00:00"
life_env
life_case "life frozen clock with offset" "$(mk_answers "$CALS" "$EMPTY" "$EMPTY")" today
export LIFE_NOW="2026-12-10T09:15:00"

export LIFE_NOW="9999-12-31T23:50:00"
life_env
life_case "life quick past the calendar" "[]" quick "buy milk 23:55"
export LIFE_NOW="2026-12-10T09:15:00"

unset TZ
life_env
life_case "life zone from localtime" "$(mk_answers "$LISTS" '{"id": "z1"}')" tasks add x --for 2026-12-12
export TZ=":Asia/Kolkata"
life_env
life_case "life zone with colon" "$(mk_answers "$LISTS" '{"id": "z2"}')" tasks add x --for 2026-12-12
export TZ="Asia/Kolkata"

# ---- leave the environment as the next suite expects it -------------------

unset GWSCLI GWS_ANSWERS GWS_LOG GWS_INDEX LIFE_NOW LIFE_TIMEOUT TZ
life_env

[ "$FAIL" -eq 0 ]
