## Context
Rule 4 of `AGENTS.md`: secret values never appear in answers, tool results, logs, errors or the audit log. An agent may
know which secrets exist, because it writes the code that uses them.

## Goals / Non-Goals

**Goals:**
- The agent declares the name, the owner writes the value, and the value never passes through the conversation.

**Non-Goals:**
- Secrets during a build, files as secrets, sharing between apps, rotation, external stores.
- Protecting values from someone with root on the server.

## Decisions
- **Manifest:** `secrets: [STRIPE_SECRET]` in the app or in a service. Names follow the rule of `env`, and the same name in
  both is refused. The message for a name in `env` that looks like a secret now points to `secrets`.
- **Values:** 1 byte to 32 KiB of UTF-8 without NUL. One value per app and name. The owner can also paste lines in the
  format of a `.env` file, which are split in the browser and shown as names before they are saved.
- **Write only.** Neither the panel nor the CLI shows a value again, only when it was set. There is no route for client
  tokens and no tool. `app_status` lists the names and whether each is set.
- `its-hosted-admin secret set <app> <NAME>` reads the value from standard input, never from an argument.
- **At rest:** AES-256-GCM with a random nonce. The app, its creation id and the name are authenticated data, so a value
  copied to another row does not decrypt. The key is a file with mode `0600` next to the database. This protects a copy of
  the database alone, not one of the whole data folder, and the guide says so.
- **Before a build**, a deploy checks that every declared secret is set. Otherwise it fails with `missing_secrets`, the names
  and where to write them, so the agent can tell the user.
- **Use:** values are decrypted when the containers are created and passed as environment variables. The stored release has
  only names. They are never build arguments.
- **Changing a value** does nothing to running containers. The panel offers "apply", which makes a new release from the
  current images with the same health gate. A rollback also uses the current values: old values are not kept.
- **Output:** before logs or failure lines leave the server, each value of that app with 8 characters or more is replaced
  by `[secret NAME]`, also line by line when it has several lines. This helps with accidents and is no guarantee: an app can
  print a value in another form.
- Errors of Docker while creating a container are already described by type and code only. A test proves it with a secret.
- Deleting an app deletes its secrets. Values can be set before the first deploy, because that is when they are missing:
  the name of the app is then reserved without a release, and shown as `not_deployed`.

## Risks / Trade-offs
- Environment variables are visible to who can use Docker on the server and to the app's own processes. Most apps expect
  them, and that person has root anyway.
- Losing the key file loses the values. The owner writes them again.
