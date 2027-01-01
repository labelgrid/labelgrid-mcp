/**
 * Catalog toolset: the consolidated entity CRUD (search/get/create/update/
 * delete across labels, artists, writers, publishers, releases and tracks),
 * image uploads, and the asset read (`get_asset`).
 *
 * Every tool selects its entity via the entity registry in `@labelgrid/core`.
 * Create/update forward a permissive `fields` object straight to the API,
 * which owns all validation — this keeps each tool a thin wrapper and lets the
 * full documented field set through without re-declaring it here. The two
 * reads are [proj] tools: concise-mode projection by default, with
 * `response_format: 'detailed'` returning the verbatim API response.
 */

import { statSync } from 'node:fs';
import {
  type ApiError,
  type ApiResult,
  DEFAULT_MULTIPART_MAX_BYTES,
  ENTITIES,
  ENTITY_NAMES,
  type EntityName,
  type FileIdentity,
  IDEMPOTENCY_KEY_PATTERN,
  REPLACEMENT_ENTITIES,
  assertAllowedExtension,
} from '@labelgrid/core';
import { z } from 'zod';
import { applyCatalogProjection } from '../projection.js';
import { releaseRef } from './releases.js';
import { type ToolDef, keyedPost } from './types.js';

/** Accepted image extensions for the catalog image uploads. */
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff'];

const entityArg = z.enum(ENTITY_NAMES).describe('The catalog entity kind.');

const idArg = z.number().int().positive().describe('The entity id.');

function rejectSeparatePublicId(input: unknown, ctx: z.RefinementCtx) {
  if (input !== null && typeof input === 'object' && Object.hasOwn(input, 'public_id')) {
    ctx.addIssue({
      code: 'custom',
      path: ['public_id'],
      message: 'Use id to select the item. Do not pass public_id as a separate argument.',
    });
  }
  return input;
}

const responseFormat = z
  .enum(['concise', 'detailed'])
  .optional()
  .describe(
    "'concise' (default) keeps high-signal fields and ids; 'detailed' is the verbatim response.",
  );

/** A permissive body of API fields, forwarded verbatim to the endpoint. */
function fieldsBody(desc: string): z.ZodType {
  return z.record(z.string(), z.unknown()).describe(desc);
}

/** Optional caller-supplied idempotency key, plumbed to the Idempotency-Key header. */
const idempotencyKey = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN)
  .optional()
  .describe(
    'Release and track only (ignored for other entities): the server deduplicates by this key for 24h — reuse the SAME key when retrying an unobserved call.',
  );

/** Rejects a path that is not an existing regular file, before any HTTP call. */
function fileError(p: string): ApiError | null {
  let isFile = false;
  try {
    isFile = statSync(p).isFile();
  } catch {
    isFile = false;
  }
  return isFile
    ? null
    : { code: 'FILE_NOT_FOUND', message: `No readable file at ${p}.`, status: 0 };
}

function entityDoc(pick: (spec: (typeof ENTITIES)[EntityName]) => string): string {
  return ENTITY_NAMES.map((name) => pick(ENTITIES[name])).join(' ');
}

const searchCatalog: ToolDef = {
  name: 'search_catalog',
  toolset: 'catalog',
  gate: 'read',
  title: 'Search the catalog',
  description: `List catalog entities of one kind, paginated. \`filters\` takes the endpoint’s own filter names, passed through verbatim — ${entityDoc(
    (s) => s.filtersDoc,
  )} Use get_catalog_item for full detail.`,
  inputShape: {
    entity: entityArg,
    filters: z.record(z.string(), z.unknown()).optional().describe('Filter names → values.'),
    page: z.number().int().positive().optional().describe('1-based page number.'),
    per_page: z.number().int().positive().optional().describe('Items per page.'),
    response_format: responseFormat,
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client }) => {
    const spec = ENTITIES[args.entity as EntityName];
    const result = await client.get(spec.path, {
      page: args.page,
      per_page: args.per_page,
      filter: args.filters,
    });
    return applyCatalogProjection(result, 'search_catalog', args.entity, args.response_format);
  },
};

const getCatalogItem: ToolDef = {
  name: 'get_catalog_item',
  toolset: 'catalog',
  gate: 'read',
  title: 'Get a catalog item',
  preprocessInput: rejectSeparatePublicId,
  description:
    'Get a catalog item by numeric ID. For a release, you can also pass its `public_id` (ULID) from `search_catalog` as `id`. Use `response_format: detailed` for the full record.',
  inputShape: {
    entity: entityArg,
    id: releaseRef.describe('The numeric ID or, for releases only, the public_id (ULID).'),
    response_format: responseFormat,
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client }) => {
    if (typeof args.id === 'string' && args.entity !== 'release') {
      return {
        error: {
          code: 'INVALID_SELECTOR',
          message: 'Only releases accept a public_id (ULID). Use a numeric ID for other entities.',
          status: 0,
        },
      };
    }
    const spec = ENTITIES[args.entity as EntityName];
    const result = await client.get(`${spec.path}/${args.id}`);
    return applyCatalogProjection(result, 'get_catalog_item', args.entity, args.response_format);
  },
};

const createCatalogItem: ToolDef = {
  name: 'create_catalog_item',
  toolset: 'catalog',
  gate: 'safe_write',
  title: 'Create a catalog item',
  description: `Create a catalog entity: pass its attributes in \`fields\` — the API owns all validation. Required and common fields per entity: ${entityDoc(
    (s) => s.fieldsDoc,
  )} A release is created in DRAFT state — add tracks, then run the release checks before distributing.`,
  inputShape: {
    entity: entityArg,
    fields: fieldsBody('The entity attributes, forwarded verbatim.'),
    idempotency_key: idempotencyKey,
  },
  annotations: {},
  handler: (args, { client }) => {
    const entity = args.entity as EntityName;
    const spec = ENTITIES[entity];
    // Only the release and track POST endpoints support idempotency keys — the
    // header is never sent for the other entities (their endpoints lack it).
    if (entity === 'release' || entity === 'track') {
      return keyedPost(
        client,
        spec.path,
        args.fields,
        args.idempotency_key as string | undefined,
        `An earlier create with this idempotency_key succeeded, and this call created nothing new. data is the ${entity} as it was then, or null when no copy was kept. It may have been changed or deleted since: read it with get_catalog_item (entity ${entity}, id from data.id). When data is null, look for it with search_catalog (entity ${entity}) by the values you sent, and use a record only when exactly one matches. A new idempotency_key creates another ${entity}.`,
      );
    }
    return client.post(spec.path, args.fields);
  },
};

const updateCatalogItem: ToolDef = {
  name: 'update_catalog_item',
  toolset: 'catalog',
  gate: 'safe_write',
  title: 'Update a catalog item',
  preprocessInput: rejectSeparatePublicId,
  description:
    'Update a catalog entity: supply only the fields to change in `fields` (same field sets as create_catalog_item). ' +
    'Once a release is submitted or distributed, some release and track fields are locked — changing one returns a 403 with code RELEASE_LOCKED_FIELDS naming them.',
  inputShape: {
    entity: entityArg,
    id: idArg,
    fields: fieldsBody('The fields to change, forwarded verbatim.'),
  },
  annotations: { idempotentHint: true },
  handler: (args, { client }) => {
    const spec = ENTITIES[args.entity as EntityName];
    return client.patch(`${spec.path}/${args.id}`, args.fields);
  },
};

/** 'writer and publisher' — read off the registry, never spelled out by hand. */
const REPLACEMENT_ENTITY_LIST = REPLACEMENT_ENTITIES.join(' and ');

const deleteCatalogItem: ToolDef = {
  name: 'delete_catalog_item',
  toolset: 'catalog',
  gate: 'safe_write',
  title: 'Delete a catalog item',
  preprocessInput: rejectSeparatePublicId,
  description:
    `Delete a catalog entity. The API refuses deletes that would orphan data — ${entityDoc(
      (s) => s.deleteNote,
    )}` +
    ` \`replace_with\` is ${REPLACEMENT_ENTITY_LIST} only; a 422 REPLACEMENT_UNAVAILABLE means nothing was deleted.`,
  inputShape: {
    entity: entityArg,
    id: idArg,
    replace_with: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        `${REPLACEMENT_ENTITY_LIST} only: the id that takes over every credit held by the one being deleted.`,
      ),
  },
  annotations: { destructiveHint: true },
  handler: (args, { client }) => {
    const entity = args.entity as EntityName;
    const spec = ENTITIES[entity];
    const path = `${spec.path}/${args.id}`;
    const replaceWith = args.replace_with as number | undefined;
    if (replaceWith === undefined) {
      return client.delete(path);
    }
    // Only two endpoints take the parameter. Dropping it for the others would
    // delete on the caller's behalf while silently ignoring the reassignment
    // they asked for, so the call is refused before anything is sent.
    if (!spec.acceptsDeleteReplacement) {
      return Promise.resolve({
        error: {
          code: 'INVALID_SELECTOR',
          message: `The ${entity} delete does not accept replace_with — only ${REPLACEMENT_ENTITY_LIST} deletes do. Delete without it, or clear the references first.`,
          status: 0,
        },
      });
    }
    return client.delete(path, { replace_with: replaceWith });
  },
};

/** Maps the label image targets to the API's imageType path segment. */
const LABEL_IMAGE_TYPES: Record<string, string> = {
  label_logo: 'logo',
  label_logo_dark: 'logo-dark',
  label_background: 'background',
};

const uploadImage: ToolDef = {
  name: 'upload_image',
  toolset: 'catalog',
  gate: 'safe_write',
  title: 'Upload a catalog image',
  description:
    'Upload a label image (logo, dark-mode logo, or background) or an artist photo from a local image file, per `target`.',
  inputShape: {
    target: z
      .enum(['label_logo', 'label_logo_dark', 'label_background', 'artist_photo'])
      .describe('Which image asset to upload.'),
    id: z.number().int().positive().describe('The label id (label_*) or artist id (artist_photo).'),
    file_path: z.string().describe('Local path to the image file.'),
  },
  annotations: {},
  handler: async (args, { client }): Promise<ApiResult<unknown>> => {
    const err = fileError(args.file_path as string);
    if (err) return { error: err };
    const ext = assertAllowedExtension(args.file_path as string, IMAGE_EXTS);
    if ('error' in ext) return { error: ext.error };
    let identity: FileIdentity;
    try {
      const st = statSync(ext.realPath, { bigint: true });
      if (!st.isFile()) {
        return {
          error: {
            code: 'FILE_NOT_FOUND',
            message: `No readable file at ${ext.realPath}.`,
            status: 0,
          },
        };
      }
      identity = { dev: st.dev, ino: st.ino };
    } catch {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `No readable file at ${ext.realPath}.`,
          status: 0,
        },
      };
    }
    const uploadOpts = { maxBytes: DEFAULT_MULTIPART_MAX_BYTES, expectIdentity: identity };
    const target = args.target as string;
    if (target === 'artist_photo') {
      return client.postMultipart(
        `/artists/${args.id}/photo`,
        ext.realPath,
        'file',
        undefined,
        uploadOpts,
      );
    }
    return client.postMultipart(
      `/labels/${args.id}/images/${LABEL_IMAGE_TYPES[target]}`,
      ext.realPath,
      'file',
      undefined,
      uploadOpts,
    );
  },
};

/** The (mode, parent) → allowed-assets matrix — the only combinations with an endpoint. */
const INFO_TRACK_ASSETS = new Set(['stereo', 'dolby', 'lyrics']);
const INFO_RELEASE_ASSETS = new Set(['square', 'tall']);
const DOWNLOAD_TRACK_ASSETS = new Set([
  'audio_16',
  'audio_24',
  'audio_32',
  'audio_preview_full',
  'audio_preview_clip',
]);

const GET_ASSET_VALID_COMBINATIONS =
  'Valid combinations: mode=info + parent=track + asset stereo|dolby|lyrics (file metadata and processing state); ' +
  'mode=info + parent=release + asset square|tall (animated cover / motion artwork video metadata); ' +
  'mode=download_url + parent=track + asset audio_16|audio_24|audio_32|audio_preview_full|audio_preview_clip (a signed download URL).';

const getAsset: ToolDef = {
  name: 'get_asset',
  toolset: 'catalog',
  gate: 'read',
  title: 'Get an asset',
  description:
    'Read a track or release asset. Valid combinations: ' +
    "(1) mode='info' + parent='track' + asset stereo|dolby|lyrics — file metadata (not the bytes) incl. processing state. " +
    "(2) mode='info' + parent='release' + asset square|tall — motion-artwork (animated cover) video metadata. " +
    "(3) mode='download_url' + parent='track' + asset audio_16|audio_24|audio_32 (WAV master) or audio_preview_full|audio_preview_clip (MP3 preview) — returns { download_url, expires_in }, a signed URL that expires roughly 10 minutes after issue; fetch it directly — do not send your API token to it. " +
    'Any other combination is refused.',
  inputShape: {
    parent: z.enum(['track', 'release']).describe('Whose asset.'),
    id: z.number().int().positive().describe('The track id or release id, per `parent`.'),
    asset: z
      .enum([
        'stereo',
        'dolby',
        'lyrics',
        'square',
        'tall',
        'audio_16',
        'audio_24',
        'audio_32',
        'audio_preview_full',
        'audio_preview_clip',
      ])
      .describe('Which asset — see the valid combinations above.'),
    mode: z
      .enum(['info', 'download_url'])
      .optional()
      .describe('info (default) returns file metadata; download_url returns a signed URL.'),
  },
  annotations: { readOnlyHint: true },
  handler: (args, { client }) => {
    const mode = (args.mode as string | undefined) ?? 'info';
    const parent = args.parent as string;
    const asset = args.asset as string;
    if (mode === 'info' && parent === 'track' && INFO_TRACK_ASSETS.has(asset)) {
      return client.get(`/tracks/${args.id}/files/${asset}`);
    }
    if (mode === 'info' && parent === 'release' && INFO_RELEASE_ASSETS.has(asset)) {
      return client.get(`/releases/${args.id}/files/${asset}`);
    }
    if (mode === 'download_url' && parent === 'track' && DOWNLOAD_TRACK_ASSETS.has(asset)) {
      return client.get(`/tracks/${args.id}/files/${asset}/download-url`);
    }
    // No endpoint exists for this combination — there is nothing to send it to.
    return Promise.resolve({
      error: {
        code: 'INVALID_SELECTOR',
        message: `No endpoint exists for mode=${mode}, parent=${parent}, asset=${asset}. ${GET_ASSET_VALID_COMBINATIONS}`,
        status: 0,
      },
    });
  },
};

export const catalogTools: ToolDef[] = [
  searchCatalog,
  getCatalogItem,
  createCatalogItem,
  updateCatalogItem,
  deleteCatalogItem,
  uploadImage,
  getAsset,
];
