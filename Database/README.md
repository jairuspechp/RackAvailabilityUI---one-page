# Database

The app uses a single SQLite file, `Database/rack-availability.sqlite` (Node.js 22.5+ built-in `node:sqlite`, no packages to install).

- Start: `npm start`, then open http://localhost:3000/
- Tables: `rack_users`, `rack_placements`, `rack_history` (see `schema.sqlite.sql`). Open the file with any SQLite viewer, such as DB Browser for SQLite.
- Accounts are rows in `rack_users`. Existing accounts are never overwritten by the server. If `admin` or `guest` is missing it is created with the default password `admin123` / `guest123`, or the value of `RACK_ADMIN_PASSWORD` / `RACK_GUEST_PASSWORD` in `.env`.
- Change a password (no restart needed): `node Database/set-password.js admin admin123`
- Passwords are stored as scrypt hashes, so edit them with the script above rather than typing text into `password_hash`. Set `is_active` to 0 to disable an account.
