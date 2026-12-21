# Agent Notes

## Git push workflow (user preference)

Before **every** `git push`, erase the stored GitHub credential so the
Git Credential Manager account picker pops up and the user can choose the
target account:

```sh
printf "protocol=https\nhost=github.com\n\n" | git credential-manager erase
git push <remote> <branch>
```

Do this automatically — do not wait for the user to ask.
