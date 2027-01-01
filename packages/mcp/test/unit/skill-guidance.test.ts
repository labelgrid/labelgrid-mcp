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

  it('answers with a note only when allow_user_note is true', () => {
    expect(skill).toMatch(
      /Answer with a note only when the issue's `allow_user_note` is true; `requires_feedback` does not tell you that/,
    );
    expect(skill).toMatch(
      /A note to an issue with `allow_user_note: false` is refused \(`ISSUE_NOTES_NOT_ALLOWED`\)/,
    );
    expect(skill).not.toMatch(/`requires_feedback` \(reply with a note\)/);
  });

  it('switches a refused document to a note only after a fresh read of the same issue, by error.code', () => {
    expect(skill).toMatch(
      /If `upload_review_document` is refused with `DOCUMENT_ISSUE_NOT_ACCEPTING`, read the same issue again by its `id` before switching to a note, and switch only if it shows `allow_user_note: true`, `status` `confirmed` and a `level` other than `answered`/,
    );
    expect(skill).toMatch(
      /if it is still missing, stop and tell the user\. A note never replaces proof that a `requirements` entry or `answerable_issues` still asks for/,
    );
    expect(skill).toMatch(
      /Branch on the tool result's `error\.code` \(it carries the API's `error_code`\) and `allow_user_note`, never on the message; with the CLI, pass `--json`/,
    );
  });

  it('answers a confirmation blocker found by id only when it requires feedback and takes notes', () => {
    expect(skill).toMatch(/each entry in `blocking_issues` gives only an issue `id` and `code`/);
    expect(skill).toMatch(/find each blocker by `id`; if one is not there, stop and report it/);
    expect(skill).toMatch(
      /When its `requires_feedback` and `allow_user_note` are both true and its `status` is `confirmed`, answer it with a note; otherwise fix it on the release/,
    );
    expect(skill).toMatch(
      /if it is still `blocking`, stop and tell the user: never add another note or upload another document to retry/,
    );
    expect(skill).toMatch(
      /Explain a fix or add context with `add_review_issue_note` on an issue whose `allow_user_note` is true/,
    );
    expect(skill).not.toMatch(/or add the requested customer note/);
  });

  it('uploads a document for a confirmation blocker once and does not treat it as cleared', () => {
    expect(skill).toMatch(
      /A blocker with `accepts_document: true` also takes a document: `upload_review_document` with the blocker's `id` as `review_issue_id`, a `type` from its `accepted_document_types`, and `track_ids` for the tracks the file covers, taken from its `affected_tracks`\. Upload it once\./,
    );
    expect(skill).toMatch(
      /an upload starts no new check and does not by itself clear the blocker: the blocker still needs its note or its fix, and confirmation is refused until then/,
    );
  });

  it('does not read accepts_document as an upload being accepted now', () => {
    expect(skill).toMatch(
      /They do not say that an upload is accepted now, and an issue whose `level` is `answered` is not answered again/,
    );
    expect(skill).toMatch(/do not upload a file that is already listed for that issue/);
    expect(skill).toMatch(
      /or upload a document when `view: 'documents'` lists the issue in `answerable_issues`/,
    );
  });

  it('re-runs the checks after a fix on a held release and finds the blocker again by code', () => {
    expect(skill).toMatch(
      /After a fix, re-run the checks: until then the report shows the findings from before the fix or none \(`stale` is true\) and confirmation is refused/,
    );
    expect(skill).toMatch(
      /Call `run_release_checks` \(`check: 'refresh_quality_report'`\); if it is refused, stop and report its `error\.code`\. Then read the report again with `response_format: 'detailed'` until `checks_in_progress` and `stale` are both false/,
    );
    expect(skill).toMatch(
      /The re-run can give an issue a new `id`, so find the blocker by its `code`; if no issue with that `code` is listed, the fix cleared it/,
    );
  });

  it('reconciles an unobserved note from the detailed read and never resends when unsure', () => {
    expect(skill).toMatch(
      /After a call whose outcome you did not see, read the issue with `response_format: 'detailed'` and compare with the note ids and text you saw before the call\. If you cannot tell whether your note is there \([^)]*\), report it as unresolved and do not resend/,
    );
  });

  it('reconciles an unobserved note on a held release from the issue level, never from an empty read', () => {
    expect(skill).toMatch(
      /While the release is on hold no read lists notes \(`view: 'issues'` is empty and the quality report carries none\), so an empty read does not mean the note is missing: the note is in only if the issue's `level` was not `answered` before the call and is `answered` after it; otherwise report it as unresolved and do not resend/,
    );
  });
});

describe('release skill: a refused distribution', () => {
  it('names issue_code and insufficient_reasons and checks verdicts before asking for a new file', () => {
    expect(skill).toMatch(
      /one entry per request code: `issue_ids`, `missing`, `document_types`, and when present `issue_code` \(the `code` that `view: 'issues'` shows for that issue\) and `insufficient_reasons`/,
    );
    expect(skill).toMatch(
      /`insufficient_reasons` may be absent or empty; when it lists reasons \(such as `unsigned` or `track_not_named`\), they cover every file judged insufficient for that request, not one file/,
    );
    expect(skill).toMatch(
      /Before asking the user to replace a file, read `view: 'documents'` and check each file's `verdict` and `verdict_reason`/,
    );
    expect(skill).toMatch(
      /Upload a corrected or replacement file under a new `idempotency_key`; reuse a key only to retry the same unchanged upload whose outcome you did not see/,
    );
    expect(skill).toMatch(/`proof_documents_required` \(the tool result's `error\.code`\)/);
  });

  it('asks for a corrected licence or document when reasons are listed and no listed document is judged insufficient', () => {
    expect(skill).toMatch(
      /`insufficient_reasons` also counts track licences, and no read shows a licence's verdict/,
    );
    expect(skill).toMatch(
      /When it lists reasons and no document in `view: 'documents'` has `verdict` `insufficient`, the file judged insufficient can be a licence on one of the request's tracks or a copy of a file judged insufficient before/,
    );
    expect(skill).toMatch(
      /Replace the licence when `missing` lists `track_license` \(`list_track_licenses` for its id, then `manage_track_license` with `action: 'update'` and the new file\), or upload a document of a type in `document_types`/,
    );
  });
});

describe('release skill: store rows', () => {
  it('reads a store row from get_catalog_item, routes the genre case on its detail and leaves the genre to the user', () => {
    expect(skill).toMatch(
      /Read the release with `get_catalog_item` \(`entity: 'release'`\): each `dsp_configs` row has `enabled`, `last_ineligibility_reason_code` and `ineligibility_detail`/,
    );
    expect(skill).toMatch(
      /`enabled` and the code are independent: a row can be on and still give a code/,
    );
    expect(skill).toMatch(
      /A non-null `ineligibility_detail` means that store does not take the release's genre/,
    );
    expect(skill).toMatch(
      /`ineligibility_detail\.suggested_genres` lists genres the store accepts and can be empty\. Changing the genre is the user's call: show the options and never pick one without asking/,
    );
    expect(skill).toMatch(
      /Another `last_ineligibility_reason_code` with a null detail: tell the user the code and do not guess a fix\. A null code gives no reason/,
    );
    expect(skill).toMatch(
      /Concise `search_catalog` rows carry neither `enabled` nor the code, and only part of the detail: read the release itself/,
    );
    expect(skill).not.toMatch(/rows do not carry them/);
  });
});
