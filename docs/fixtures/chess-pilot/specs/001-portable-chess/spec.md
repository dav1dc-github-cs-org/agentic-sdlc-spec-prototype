# Feature Specification: Portable Chess Practice

## User Scenarios & Testing

### User Story 1 - Play locally (Priority: P1)

Play on the same device without a start screen. Make a legal move, see the
updated turn and history, and reject an illegal move without changing the game.

### User Story 2 - Practice against the computer (Priority: P1)

Play as either color. The computer plays one legal move per turn. Undo during a
queued reply restores the prior position and makes the old reply ineffective.

### User Story 3 - Finish and restart (Priority: P1)

Play through checkmate. Undo the final move or start a new game.

### User Story 4 - Use the portable board (Priority: P2)

Serve the copied build at a root or nested path. Use the keyboard or touch.
Change the board orientation and window size without losing the game.

### Edge Cases

- Invalid moves, special moves, and terminal positions use the same rules engine.
- A callback from a hidden page, old game, or undone position cannot commit a move.
- Network loss after readiness does not end play. Offline reload is out of scope.

## Requirements

### Functional Requirements

#### REQ-001-001

Start in Local two-player mode with the standard
32-piece position, White to move, and White at the bottom. h1 is light. Show
coordinates, current mode/side to move, move history, New game, Undo, and Flip.
The first screen is the board, not a landing page, tutorial, or sign-in screen.

- Given a fresh page, When it loads, Then show the standard position immediately with White to move and all named controls visible.

#### REQ-001-002

Only a human-controlled piece of the side to move
can be selected. Show its legal destinations, distinguishing captures. Selecting
it again or pressing Escape clears selection; another friendly piece replaces
selection. An illegal target retains selection and announces the invalid action
without changing committed state. Distinguish selection, last move, and check
without relying on color alone. Dragging is optional, never required.

- Given White has selected e2 on a fresh board, When White selects e5, Then announce the invalid move and keep selection, board, turn, and history unchanged.

#### REQ-001-003

Use the pinned rules library as the single authority
for legal moves, captures, king safety, check, and position history. Do not
reimplement move generation or allow a move that leaves one's king in check.
Kings are never captured. UI actions, computer choices, and tests use the same
application state owner; the board view does not maintain a second rules engine.

- Given the initial position, When the application lists its legal moves, Then report 20 moves including e2-e3, e2-e4, g1-f3, and g1-h3.
- Given the position `k3r3/8/8/8/8/8/4R3/4K3 w - - 0 1`, When White attempts e2-f2, Then reject the move because it exposes the king.

#### REQ-001-004

Support both castling sides for both colors,
including lost rights and check/transit restrictions. Support en passant only
on the immediately eligible turn and only when the moving king remains safe.
Human promotion offers queen, rook, bishop, and knight before committing;
Cancel/Escape leaves the pre-move state unchanged and restores focus. Other
game-changing controls are unavailable until promotion is resolved. Computer
promotion uses the full legal move selected by the library, without a dialog.

- Given fresh instances of `r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1`, When White castles on either side and then undoes, Then the king and rook use g1/f1 or c1/d1 before Undo restores the original position and rights.
- Given `4kr2/8/8/8/8/8/8/4K2R w K - 0 1`, When White attempts O-O, Then reject the move because the king would cross attacked f1.
- Given `1. e4 a6 2. e5 d5`, When White plays e5-d6 and undoes it, Then the d5 pawn is removed and then restored with the capture opportunity, which expires after an intervening move.
- Given `7k/P6p/8/8/8/8/8/7K w - - 0 1`, When the pawn moves from a7 to a8, Then each of the four promotion choices works, human cancellation changes nothing, and a complete computer promotion needs no dialog.

#### REQ-001-005

Announce check and the side to move. End on checkmate,
stalemate, insufficient material, threefold repetition, or the fifty-move rule,
with a specific reason and `1-0`, `0-1`, or `1/2-1/2`. Evaluate checkmate first,
then stalemate, material, repetition, and fifty-move in that order. Use the
library's history-aware repetition and half-move counters, not a board-image
comparison. Material draws cover bare kings, king plus a lone bishop/knight
versus king, and bishops-only positions with all bishops on the same square
color; two knights versus king is not automatically drawn merely because mate
cannot be forced. For this casual pilot repetition and fifty-move draws are
automatic, not claim-based; do not claim full tournament adjudication or general
dead-position detection. Ending locks board moves, not Undo, Flip, or New game.

- Given the local moves `1. f3 e5 2. g4`, When Black plays Qh4#, Then report checkmate and `0-1` and prevent further board moves.
- Given `7k/5Q2/6K1/8/8/8/8/8 b - - 0 1`, When the application evaluates the position, Then report stalemate and `1/2-1/2`, not checkmate.
- Given bare kings or two knights versus king, When the application evaluates material, Then draw the bare-kings position but do not draw the two-knight position on material alone.
- Given `1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1`, When Black plays Ng8, Then report a draw on the third occurrence and restore a nonterminal position on Undo.
- Given `7k/8/8/8/8/8/R7/K7 w - - 99 50`, When White plays Ra3, Then count 100 half-moves and report a fifty-move draw; a pawn move or capture resets the counter in its own test.

#### REQ-001-006

Display the committed main line in the library's
Standard Algebraic Notation (SAN), grouped by move number. Captures, castling,
promotion, checks, and mate are represented correctly. History, turn, last-move
marker, and result always agree with the board. Selecting a piece adds no move.

- Given a fresh Local game, When White selects e2 and moves to e4, Then show `1. e4` and Black to move with only one entry in history.

#### REQ-001-007

Computer mode offers human White or Black and
one level labelled `Basic computer`. Select uniformly from the current legal
move list, including complete promotion choices, using a supplied random value
in `[0, 1)`. Production may use `Math.random`; Node tests supply fixed values.
The computer performs no minimax, evaluation search, remote inference, or
prediction of human moves. No second engine, worker, WebAssembly, engine data,
or difficulty dependency is required. This is a legal-move practice partner,
not a strong opponent; make no Elo or tactical-strength claim.

- Given an ordered legal move list that includes a promotion, When the random input is zero or just below one, Then choose the first or last complete move respectively and choose no move in a terminal position.

#### REQ-001-008

Keep one active reply request. Queue at most one computer callback for a
foreground ongoing game on the computer's turn, including its opening move when
the human is Black. Expose a brief computer-turn status and disable human board
moves for that turn, but keep other applicable controls responsive. Do not run
a continuous loop. Bind the callback to its game instance, position revision,
and request identity; accept it once only while all still match. Revalidate the
selected move through the rules library before committing. Invalid/duplicate
human events or stale callbacks never partially update board, history, or result.
Cancel and invalidate queued replies before undo, opening New game, or disposing
of the game. Pause replies while a dialog is open or the page is hidden; resume
one fresh callback when appropriate. An old reply is ignored even if its move
would be legal in the replacement position. No reply occurs after game over.
Unexpected chooser errors preserve state and show a bounded error with Retry,
Undo where applicable, and New game; no retry loop or invented move/result.

- Given a reply queued after human e4, When the human undoes the move and the old callback runs twice, Then neither invocation changes the restored initial position.
- Given a queued reply, When the page is hidden or a setup dialog opens and play resumes, Then ignore the old callback, preserve the committed state, and queue at most one fresh reply.
- Given a reply queued in Computer mode, When the human confirms a new Local game before that reply runs, Then the old callback cannot change the new game.

#### REQ-001-009

In Local mode remove one half-move. In Computer mode
restore the position immediately before the most recent human move, removing
that move and any following computer reply, so the human can choose again.
Disable Undo with no prior human move in Computer mode, including after the
computer's opening White move. Cancel outstanding replies first. Restore all
rights, captures, promotion, counters, repetition history, turn, and result.
Undoing a terminal move re-evaluates the restored position. There is no redo;
a subsequent move replaces the undone continuation.

- Given a human e4 and a controlled computer e5, When the human selects Undo, Then remove both moves, restore the human's turn, and do not queue a replacement reply.
- Given the completed local checkmate `1. f3 e5 2. g4 Qh4#`, When the human selects Undo, Then remove Qh4#, clear the result, and restore Black's turn.

#### REQ-001-010

New game offers Local or Computer, and human
White/Black for Computer. It defaults to the current settings; the first Computer
choice defaults to human White. Confirming explicitly discards the old game,
starts the standard position, and orients Computer games toward the human.
Local games preserve the prior orientation. Cancel preserves committed state
and resumes one pending computer turn if needed. Settings never change midway
through a game. Flip rotates only the view and coordinates; pieces/text stay
upright, selection clears, and turn/human ownership/history never change.
Do not auto-flip after turns. Flip alone does not invalidate a current reply.

- Given a new Computer game with the human as Black, When the human flips during the queued opening move, Then the computer still makes exactly one White move and Flip changes neither square identity nor human ownership.

#### REQ-001-011

Keep board controls usable at all sizes. Use stable square board dimensions,
eight equal rows/columns, contrasting squares, and recognizable original SVG
piece artwork stored as text. No external images, fonts, or platform-dependent
chess glyphs. Provide one tab entry to the board, visual-direction arrow-key
navigation, Enter/Space activation, Escape cancellation, and normal Tab exit.
Expose square names, piece/color, selection, and legal targets to assistive
technology. Announce moves, turn, check, errors, and results without stealing
focus. Dialogs have names, contained focus, and focus restoration. Use visible
focus and contrast of at least 4.5:1 for normal text and 3:1 for controls/focus.
At 320, 390, 768, and 1280 CSS pixels and 200% text zoom, no horizontal scrolling,
overlap, or clipped controls/labels. Vertical scrolling is fine. Non-board
controls are at least 44 by 44 CSS pixels and board squares at least 32 pixels
at the narrowest viewport. Keep history beside or below the board as space
permits. Resizing preserves the game; reduced-motion settings are respected.

- Given a game in progress, When a human uses only keyboard controls, resizes through the specified widths and zoom, then uses touch and flips the board, Then the board remains usable by the stated dimensions and focus rules and retains the game.

#### REQ-001-012

Keep game state only in page memory.
Refresh starts a new Local game; do not claim save/resume. No cookies, browser
persistence, analytics, accounts, uploads, permissions prompts, or external
runtime requests. After the app's own static assets load, both modes, undo, flip,
and new game continue after network loss. Cold-start/offline reload, PWA install,
and direct `file://` opening are not required. Render data as text or trusted
artwork, not executable user-controlled markup.

- Given the app has loaded its assets, When the human disconnects the network and plays, undoes, flips, and starts either mode, Then all actions work without more requests; a refresh with assets available starts a new Local game.

#### REQ-001-013

Keep the packaged app separate from the source. Use `npm run build` unchanged
and a new Node-standard-library packaging script under `apps/chess/`. The script
copies only compiled chess modules, application HTML/CSS/JS/artwork, and the
pinned vendor files/license into a self-contained folder under `dist/`. It must
not fetch packages, invoke a new bundler, copy controller/test modules, or require
a new manifest, lockfile, or compiler configuration. Document exact commands,
working directories, output paths, entry URL, and a local serving command using
installed tooling or a small Node-standard-library server. No `npx` downloads
are a prerequisite for building, testing, serving, or playing this pilot.
The copied output must work at `/` and `/demo/chess/` on an ordinary static
host. All relative module/asset references stay inside it and match actual output
paths; no runtime imports from the repository, parent build folder, `node_modules`,
CDN, or site-root absolute application paths. No custom routes, headers, secrets,
or cross-origin isolation. An asset/rules load failure displays an explicit
error, not an apparently working board. Generated output is not an agent proposal
or a request for deployment/release automation.

- Given the packaged output is copied outside the source tree, When the package paths are checked and the app is served at root and at `/demo/chess/`, Then modules and assets resolve inside the output, the license is present, and no repository or external runtime import is needed.

#### REQ-001-014

Add discovered Node tests for application
state, all rules examples in this spec, computer choice/cancellation, undo, mode changes,
and package integrity/import resolution. Test the pinned library through the
same application integration used by the browser, not a substitute npm version.
Use fixed random values and controlled scheduling for computer tests. Assertions
state expected outcomes independently; a coverage percentage is not a criteria
map. All authored game behavior belongs in covered TypeScript under `src/chess/`,
with the browser layer limited to DOM/event wiring. Existing coverage thresholds,
baseline non-regression, CodeQL, audit, and secret gates remain unchanged.

- Given the final candidate commit, When the existing verification runs, Then discover the chess tests, check each automated example, and keep the baseline and all configured gates intact.

#### REQ-001-015

Browser behavior is checked by a human
before merge, not by adding a required Playwright/Chromium/WebKit workflow. The
final documentation must give exact steps and expected results for the human
checks in this spec. Record browser/device versions and results when executed; absent tooling
leaves these checks explicitly pending for human review, not falsely passed and
not by itself a research-stage prerequisite. Existing browser tools may provide
additional evidence but must not require installation or workflow changes. No
agent may claim that Node tests or static CSS assertions prove browser behavior.

- Given a review-ready build, When a human uses current desktop Chromium and current mobile Safari or Android Chrome, Then record the versions and results for portable serving, legal play, both computer colors, viewport and input checks, and network loss after load before merge.

## Success Criteria

### Measurable Outcomes

- Both modes are playable. Every required automated example passes on the final
  commit. Check symmetric and negative cases, not only the examples.
- A human completes all five checks from the source brief before merge:
  portable serving, local play, computer play, responsive controls, and operation
  after network loss. Record the commands, URLs, browser and device versions,
  screenshots for desktop and mobile, and any pending checks.

## Assumptions

- Use FEN positions only as test inputs. Exclude import, export, accounts,
  clocks, network play, persistence, stronger AI, and deployment automation.
