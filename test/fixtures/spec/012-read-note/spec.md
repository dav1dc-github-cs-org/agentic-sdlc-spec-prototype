# Feature Specification: Read a note

## User Scenarios & Testing

### User Story 1 - Read a saved note (Priority: P1)

I want to read a note after I save it.

### Edge Cases

A note can be empty.

## Requirements

### Functional Requirements

#### REQ-012-001

The reader must show the saved note.

- Given a saved note, When I open it, Then the reader shows its text
- Given a blank note, When I open it, Then the reader shows an empty page

## Success Criteria

### Measurable Outcomes

The reader shows the exact saved text for all ten sample notes.
