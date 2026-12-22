import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The release skill is read as one line of text, so a rule may wrap anywhere.
const skill = readFileSync(
  new URL('../../../../skills/labelgrid-release/SKILL.md', import.meta.url),
  'utf8',
).replace(/\s+/g, ' ');

describe('release skill: answering review requests', () => {
  it('omits track_ids only when the file covers the whole release', () => {
    expect(skill).toMatch(
      /For any other request, leave `track_ids` out only when the file covers the whole release: a document with no tracks counts for every track/,
    );
  });

  it('always sends track_ids for a track-scoped request', () => {
    expect(skill).toMatch(
      /A request whose `scope` is `track` is refused without `track_ids`: always list the tracks the file covers for it/,
    );
    expect(skill).toMatch(
      /If an upload without `track_ids` is refused because a track link is required, the request is track-scoped: pass its tracks/,
    );
  });

  it("takes track ids from the issue's affected_tracks, never from a listed document", () => {
    expect(skill).toMatch(/its `affected_tracks` are the tracks the request is about/);
    expect(skill).toMatch(
      /The `track_ids` on the documents in that view belong to files already uploaded\. Never copy them into a new upload/,
    );
  });

  it('answers a request missing from answerable_issues from the refusal, never without its id', () => {
    expect(skill).toMatch(
      /A request can be missing from `answerable_issues` although the refusal lists `review_document` for it\. Then use the refusal's `issue_ids` and `document_types`\. If that upload is refused, use the licence route when `missing` lists `track_license`; otherwise report the refusal to the user\. Never drop `review_issue_id` to get an upload through/,
    );
  });

  it("does not add the same answer again to an issue at level 'answered'", () => {
    expect(skill).toMatch(
      /`answered` \(your reply is in and LabelGrid acts next: do not add the same answer again, even though `requires_feedback` is still true\)/,
    );
  });

  it('works through every item of a proof-of-rights request; answered is not complete', () => {
    expect(skill).toMatch(
      /The request can list several numbered items \(files to upload, questions to answer in a note\): do each one that is not done yet\. After an amendment, do not send again what you already sent for an earlier item; if you cannot tell which items are done, ask the user\. `answered: true` does not mean every item is done, and a later item can be added/,
    );
    expect(skill).toMatch(
      /Where `revision` is present, an amendment raises it and returns `answered` to `false`; a request amended before the API sent `revision` can still show `answered: true`\. Where it is absent, `answered` can stay `true` after an item is added: compare the text\. A document for a later item or a later request needs a new `idempotency_key`/,
    );
  });

  it('checks a proof-of-rights request is still open and unchanged before writing', () => {
    expect(skill).toMatch(
      /`attention_owner` stays `none`, so check the field itself, also when you found the issue in `view: 'issues'`/,
    );
    expect(skill).toMatch(
      /When you show the request to the user, note its `issue_id`, `revision` and `opened_at`: a higher `revision` is an amended request, another `opened_at` is a new one/,
    );
    expect(skill).toMatch(
      /Before any write: read the release again and require a non-null `post_approval_ask`; read `view: 'issues'` and require the issue with that id to have `status` `confirmed`; read its `custom_description` and check it still says what the user approved\. If the request is closed, its text changed, or one of the three noted values changed, appeared or is gone, stop and tell the user/,
    );
  });

  it('reconciles an unobserved note from the detailed read and never resends when unsure', () => {
    expect(skill).toMatch(
      /After a call whose outcome you did not see, read the issue with `response_format: 'detailed'` and compare with the note ids and text you saw before the call\. If you cannot tell whether your note is there \([^)]*\), report it as unresolved and do not resend/,
    );
  });
});
