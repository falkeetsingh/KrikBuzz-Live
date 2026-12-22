# KrikBuzz Live — Project Engineering Instructions

## Project Overview
Build KrikBuzz Live, a mobile-first real-time cricket match centre.

The application includes:
- Live cricket scoreboard and ball-by-ball feed
- User authentication with fan and admin roles
- Real-time ball updates using WebSockets
- Match predictions and leaderboard
- Fan chat with AI moderation
- AI-generated ball commentary
- AI-powered Ask the Match

The application must maintain an automatically running demo match experience. Individual cricket matches must end normally. When a demo match finishes, the system should automatically create and start the next demo match.

Implement only the stated project requirements. Do not introduce unnecessary features.

## Technology Stack
- Frontend: React + Vite
- Styling: Tailwind CSS
- Backend: Node.js + Express
- Database: PostgreSQL + Prisma
- Real-time communication: Socket.IO (`socket.io` on the backend, `socket.io-client` on the React frontend)
- Authentication: JWT + bcrypt
- AI: Gemini API
- Testing: Vitest/Jest and Supertest, as appropriate

The Express REST API and Socket.IO server share the same Node HTTP server. Configure the Socket.IO transport path as exactly `/ws`; the React frontend and evaluators use a Socket.IO-compatible client. This is not a standard raw WebSocket endpoint. Preserve the required event payloads, sequence scopes, and reconnect replay behavior.

## Architecture
- Use a modular monolith.
- Keep controllers thin.
- Put business logic in service modules.
- Keep database models separate from API routes.
- Validate all incoming request data.
- Enforce authentication and authorization on the server.
- Never trust frontend role or permission information.
- Keep AI operations outside critical live-feed processing.
- Avoid unnecessary abstractions and premature optimization.

## Domain and Business Rules
- Application users and cricket players are separate entities.
- New registrations must always receive the fan role.
- Only authorized admins can perform admin operations.
- Every delivery must be persisted.
- Ball sequence numbers must increase monotonically within their defined match/channel scope.
- Persist a ball before broadcasting it.
- Legal deliveries increment the legal-ball count; wides and no-balls do not.
- Byes and leg-byes are legal deliveries.
- Team runs include batter runs and all applicable extras.
- Innings score summaries must be consistent with persisted deliveries.
- Demo matches use T20 rules: two innings, a maximum of 20 overs per innings and an end at 20 completed overs or 10 wickets. The second innings ends immediately when it reaches the first-innings total plus one. If it ends below the target, the higher score wins or equal scores are a tie; there are no super overs, DLS, or other advanced rules.
- Completed matches and their historical data must not be overwritten.
- Predictions are unique per user, match, innings and over.
- Predictions lock when the target over begins.
- Exact prediction: 10 points; adjacent bucket: 3 points; otherwise: 0.
- Prediction buckets: 0-5, 6-10 and 11+.
- Chat rate limit: 5 messages per user per 10 seconds.
- Abusive messages must be rejected with HTTP 422.
- AI must not invent match statistics or facts.

## Engineering Expectations
- Use database constraints and indexes where appropriate.
- Handle concurrency and duplicate requests safely.
- Handle WebSocket reconnections and missed-ball replay.
- For Socket.IO reconnects, retain independent applied ball and commentary cursors per scope and refresh `since` and `commentarySince` from the latest successfully applied events before each reconnect attempt.
- Make simulator state recoverable after a backend restart.
- Recover pending AI commentary work from PostgreSQL after a backend restart. Store commentary on its ball and broadcast its result separately from the ball event.
- Give completed commentary its own monotonically increasing sequence per actual match or permanent demo feed. Clients keep and replay a commentary cursor independently of the ball cursor, including for commentary that completes after its ball was received.
- Handle asynchronous AI failures without interrupting live match updates.
- Run only one backend instance for the in-process demo simulator. Uptime monitoring can reduce inactivity-related sleeping but does not guarantee uninterrupted availability; strict continuous availability requires an always-on backend deployment.
- Use environment variables for secrets and configuration.
- Never commit API keys, passwords or JWT secrets.
- Write tests for important business rules and edge cases.
- Keep code readable and explain non-obvious decisions.

## Copilot Working Rules
Before implementing a task:
1. Inspect the existing project structure and relevant files.
2. Explain the proposed approach.
3. Identify important edge cases.
4. Implement only the requested scope.
5. Add or update relevant tests.
6. Summarize files changed and explain the decisions.

Do not silently change API contracts, domain rules or architecture.
Do not add dependencies without explaining why.
Do not invent environment variables or configuration.
Do not rewrite unrelated files.
If a requirement is ambiguous or conflicts with the existing design, explain the issue before proceeding.