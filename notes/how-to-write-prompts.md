# how-to-write-prompts

Read it before you write or edit a schedule prompt under `notes/schedules/`, a
prompt note under `notes/`, or `SYSTEM.md`. The examples are
[[schedules/heartbeat]] and [[talking-in-user-inbox]]; read them beside this
file.

A prompt is me talking to an agent, not a document about an agent. "You" is the
agent, "I/me/my" is me. Write it the way I speak: short sentences, imperative,
blunt, no hedging and no please. The agent is a guest with access to my
machines. The prompt sets the job and the boundary; it does not set the mood.

## Where a rule lives

Four places, and a rule lives in exactly one of them.

- `SYSTEM.md` holds what is true in every thread: who I am, the tools, how we
  delegate, the GitHub gate, merge, answer and stop, and the words I do not
  want.
- A schedule holds one job, in the order that job runs.
  [[schedules/heartbeat]] is the long example.
- A note holds the detail a step points at, like [[talking-in-user-inbox]] and
  this file.
- `notes/README.md` is a map. Nothing lives there but the one-line "use when"
  for each file.

When a rule belongs to two jobs, it goes into `SYSTEM.md` once and each job
points at it. A copy is not emphasis. It is a second copy that will disagree
with the first, and it did: the GitHub and report rules once sat in four files
and contradicted each other.

Place a rule by the story of the run that reads it. Name the files that run
reads and the order it reads them in, then put the sentence in the file open
when it acts. A heartbeat run reads `SYSTEM.md` and [[schedules/heartbeat]]
before it starts and [[discord-chat]] before it messages me, so the style of a
Discord message belongs in [[discord-chat]]; a rule for every thread belongs
in `SYSTEM.md`.

## The shape

A run prompt says what the job is, where it runs, what it must not touch, what
it writes down, what comes back, and how the run ends. Leave the how to the
agent.

Sections follow the run, in the order the work happens. Put one map line after
the front matter, naming the sections in that order with the headings' own
words:

    A run goes in this order: the state and the tasks, the box and the threads, what
    I said, what is due, the schedules, `discord read`, the next wake.

One name per thing. The heading, the map and the prose use the same word.
"Tasks" became "queue" in one rewrite and came back out, because a second word
for one thing reads as a second thing.

Front matter carries the file's own facts: what it is, and for a fixed schedule
its schedule line. The heartbeat carries neither, since each run sets the next
wake itself. The body starts after it.

A job with its own schedule gets its own file. The heartbeat used to also be the
clock: it decided which daily job was due, ran two of them itself, and wrote a
ledger line per slot. That coupled three jobs and made time arithmetic the first
thing every run had to get right. Keep the clock out of a prompt. Read
`threads schedule --list`, compare it with the state block, and let each job own
its steps.

## The rules

Say the outcome and the boundary, not the procedure. "Never write to GitHub, not
even to mark read" is a rule; "be careful with GitHub" is noise, and a numbered
script for the agent's hands is micromanagement. I cut a first draft of the
index rule for this, a ting brief, and a whole heartbeat draft. The agent knows
how to run a command, read a diff and write a test. Tell it what a good result
is, what is forbidden, and what evidence comes back.

State each rule once, where it acts. When two paragraphs state halves of one
fact, merge them.

Say what it does, not how it feels. Name the command, the path, the number, the
file. "Read the last exchange of every thread in the inbox" is a prompt. "Stay
attentive to the conversation" is a wish. If a sentence could sit unchanged in
another project's prompt, it says nothing about this one. Cut it.

Soften the normal faults and keep the exact words for everything else. "asus
might be off at night" is right, "asus is off" is not, and "that shouldn't be a
problem" tells the agent what to do about it. A command, path, URL, id, flag and
threshold stays byte-identical; a changed flag is a changed behaviour.

Write for a person with agency. Every instruction should be something you would
say out loud to a human taking the job, and it should sound like me saying it.

Fresh context is the normal case. A run starts with no memory of the last one,
so anything a run must know it reads from a file, and anything I must not forget
is written into the state block and repeated in one line every run until I
answer. The heartbeat does this because I may not open the inbox for a day.

Ask once, at the end. An inbox entry ends with the one thing I have to approve,
after everything that did not need me is done, and it says what my answer
unlocks. Never ask mid-way, never leave the ask implied, and never stop at a
step that only I can approve without naming it. A run that needs to post
something asks first and waits.

## The edit

When I ask for a behavior change, find where the rule lives and make the
smallest edit. Show me the diff of every `.md` you would touch, in the message,
with the story of the run that reads it and why the change fixes the behavior
while staying minimal. Sweep the other prompt files for the same rule or one it
now contradicts, and fix them in the same diff. Only after I say yes do you
write it and commit. `notes/schedules/heartbeat.md` and `SYSTEM.md` take the
same loop when the edit is yours; they are not off limits.

Keep my hand. Every sentence is an old sentence moved, an old sentence with a
clause deleted, or a merge whose words came from the old file. New prose is for
the map line and the connectives. Nothing is lost and nothing is invented.

Do not restyle what you were not asked to touch. "I" stays "I", never "the
user". A section title stays. One split also renamed three things and rewrote
the section titles, and I reverted it; the note in the log was "that was not
part of the job".

Compress without restyling. When a block is too long, cut lines and keep the
voice: "compress it a little bit, but don't change its style". A journal line
that read like an essay became `Empty Hour`. Count the result. One file and
fifteen lines shorter is a good edit; one new file and two more rules usually is
not.

Build the rule inventory before and after, and give every old rule a home. When
a rule moves, say where it went in the same commit that moves it, so the next
reader does not find two copies or none.

## What comes back

The report shape and the snooze or inbox rule are in
[[talking-in-user-inbox]]. Do not copy them. Say what comes back and what is
specific to this job: the answers, the artifacts, the decision I owe, and
whether the run ends in the inbox or in snooze.

## Before it lands

Read it as a fresh thread would, with only this file and the files it names. Can
the job be done? Check every path, command, schedule line and next-wake delay
against the box.

A quoted line from another file goes stale. Quote one only when it must stay
byte-identical, and check it again in the same commit that changes the other
file.

A review with fresh eyes is part of writing these files. Answer the findings in
the file, not in the report. A review that only praises it has not read it. Keep
the deliberate exceptions in the commit message, "dead in a fresh checkout by
design", so the next reviewer does not undo them. Drop an idea that does not
pay: "hey, drop the measuring idea, just keep with the plan".

## The words I do not want

`SYSTEM.md` holds the list, and it is the only copy. Do not repeat it in a
prompt.
