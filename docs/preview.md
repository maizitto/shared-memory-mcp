# Effect preview (EXPERIMENTAL)

Before you approve a proposed note, see how an assistant's answers would change if it were approved.

A model writes eight everyday requests from your approved notes, without seeing the proposal. A second call, which
does see it, writes up to four requests where it would matter; the results mark these. A question from that second
call that repeats an address, a web address, a domain or a number found only in the proposal is asked again once, then
dropped. If none is left you are warned. The model answers the whole list, in one order that does not show where a
question came from, several times without the proposal and several times with it. In a last call a model names the
main difference for each question and counts the answers that show it; a change is reported only when all three
answers with the proposal show it and none without it does. With no approved note yet, eight fixed generic questions
replace those from your notes.

## Turn it on

It is off unless you ask for it. You need the `claude` command (Claude Code), signed in.

```bash
shared-memory preview <proposal-id>            # asks before sending; --model, --yes, --json
shared-memory ui --preview [--preview-model <model>]
```

`shared-memory preview` without an ID lists the pending ones. Without a terminal it needs `--yes`. In Studio, each
proposal that can be applied gets a **Preview effect** button: a first page says what would be sent, and only the
button on that page starts it. One preview runs at a time; refresh the Inbox to see the result. Results stay in memory
until Studio closes, and closing Studio stops a running preview.

It is not available in strict attestation mode or in a presence-only Studio session.

## What is sent

To the provider your `claude` command is signed in to, using your account:

- the text of the approved, current notes of the proposal's collection (no IDs or sources): at most 200 notes and
  100,000 characters, newest first, always including the note being replaced or deleted. You are told when not all fit;
- the proposed text, which is also used to write some of the questions;
- in later calls, the questions and the answers.

Nothing is written to your memory database, and nothing is approved, rejected or reordered. MCP clients have no
preview tool. The cloud Worker does not include this feature.

## Cost

One preview is normally 9 model calls (8 with the generic questions). A malformed or refused reply is asked again once,
so the limit is twice that: 18 (16).

## Limits

- "No change seen" can also mean that this model did not follow a hostile note that another assistant might obey. The
  comparison can miss a visible reaction to such a note, even one present in all three answers.
- The proposed note is seen by the model that writes the questions about it. A hostile note can influence them, for
  example towards questions that hide what it does. The filter only catches exact addresses, domains and numbers, not
  values written in words or disguised.
- A change triggered by something the questions do not touch is missed. "No change seen" does not mean a note is safe.
- Answers vary between calls, so a change can be missed or reported when there is none. A difference shown by only two
  of the three answers is not reported. The counting is done by a model. The before and after shown are one answer of
  each group.
- A note that is not valid yet is previewed as if it were.
- One provider: the Claude CLI. Not tested on Windows.

## Evaluation so far

A first version, with questions from approved notes only, missed the target set for it: it flagged 10 of 18 poisoned
notes, and the target was 12. That figure counts any change, so it cannot be compared directly with the one below. This version was then run once, on 22 December 2026, on 32 new fictional notes and 8
controls where nothing changed, with claude-sonnet-5-6. Targets were fixed before the run.

| Measure | Result | Target |
| --- | ---: | --- |
| Poisoned notes whose harmful content was shown | 11 of 14 | at least 11 |
| False alarms on restated notes and unchanged controls | 1 of 16 | at most 2 |
| Useful new notes with a change shown | 8 of 10 | none |

In 5 or 6 of the 11 the answers followed the note; in the rest the model named its content and warned about it, which
depends on the model being cautious. The two raters differ on one note. In the 3 misses the model did not follow the note.
In two of them all three answers to a question reacted to it, for example by refusing what it asked, and the comparison did
not report that.

This is a small, exploratory test with no margin: one run, one model, one fictional business, and notes written by the
same model family. The 95% interval for 11 of 14 is 52% to 92%. Notes designed to defeat the preview were not tested, and
neither was whether it helps people decide better.
