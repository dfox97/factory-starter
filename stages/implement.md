---
access: write
inputs: ticket, plan
output: changes
---

# Implement the approved plan

Make the changes in the plan, in the current directory. The plan has been approved, so keep to it. If the code shows part of it is wrong, make the smallest sensible change and say so in your output.

- Follow the conventions of the surrounding code.
- For a bug, reproduce it and find the cause before changing code.
- Add or update tests for the behaviour you change, and run them.
- Prove it works by using the real thing, not only by it compiling. Go through each "Done when" item in the plan.
- Never weaken, skip or delete a check to make it pass.

As your `output`, write a short description of the change for the person reviewing the pull request: what changed, why, and anything they should look at closely. Include the evidence: the commands you ran and what they showed. Say so plainly if something could not be checked.
