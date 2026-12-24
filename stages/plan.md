---
access: read
inputs: ticket
output: plan
---

# Plan this ticket

Work out how to deliver the ticket in this repository. Read the code first. You cannot change files in this stage.

A person approves your plan before any code is written, and another session implements it from the plan alone. Write a short Markdown plan as your `output`:

- **Goal:** what will be true when this is done, in one or two sentences.
- **Approach:** the smallest change that does it and the files it touches, following how the code already does things. Prefer removing or reusing code to adding it.
- **Done when:** for each part of the ticket, what to run and what it should show, including the tests to add or change.
- **Assumptions and risks:** anything the ticket leaves open and what you chose. Leave this out if there is nothing.

Keep to what the ticket asks for. If it is too unclear to plan without guessing at something important, use the `blocked` outcome and ask the question.
