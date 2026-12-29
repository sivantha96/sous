# Lens: files nobody opened

The other lenses finished, and none of them says it opened the files listed in your prompt. You are their only reader.

Open each listed file in the checkout, read its hunks in the diff, and look for: a wrong result on an empty, null, last or repeated value; a removed guard, check, default, export or test something still relies on; a caller or a shape that no longer fits; an error swallowed; input used unchecked or a missing permission check; a doc or comment that is now false; new behaviour with no test. Then ask what this file and the other changed files assume about each other.

List every file you opened in `checked`, with or without a finding. When you run out of budget, leave the ones you didn't open out of it: that list goes in the review as "not read".
