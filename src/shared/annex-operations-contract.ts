/** Paired-computer operation catalog (#5475). Describes existing bytes; never authorizes requests.
 * phoneUses records current phone consumption, not whether a principal is authorized.
 * Sources: annex-server.ts handlers/route table, annex-authorizer.ts,
 * shared/host-availability.ts, shared/remote-sound-pack-import.ts and sound-pack-import-model.ts.
 */
export const ANNEX_CONTRACT_VERSION = 1;
/** Retain the previous contract when the current version advances (#4012). */
export const ANNEX_CONTRACT_MIN_VERSION = 1;
export interface AnnexContractRange { min: number; max: number }
export const ANNEX_CONTRACT_RANGE: Readonly<AnnexContractRange> = {
  min: ANNEX_CONTRACT_MIN_VERSION, max: ANNEX_CONTRACT_VERSION,
};

export function parseAnnexContractRange(raw: unknown): AnnexContractRange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(value, 'min')
    || !Object.prototype.hasOwnProperty.call(value, 'max')) return null;
  if (!Number.isInteger(value.min) || !Number.isInteger(value.max)
    || (value.min as number) < 1 || (value.max as number) < (value.min as number) || (value.max as number) > 10000) return null;
  return { min: value.min as number, max: value.max as number };
}

/** Highest shared version. Missing remote range is legacy: keep feature/probe negotiation. */
export function negotiateAnnexContractVersion(local: AnnexContractRange, remote?: AnnexContractRange): number | null {
  if (!remote) return null;
  const a = parseAnnexContractRange(local), b = parseAnnexContractRange(remote);
  return a && b && Math.max(a.min, b.min) <= Math.min(a.max, b.max) ? Math.min(a.max, b.max) : null;
}

export type AnnexSchemaValue = null | boolean | number | string | AnnexSchemaValue[] | { [key: string]: AnnexSchemaValue };
/** JSON Schema Draft 2020-12 subset; refs always use the standard $ref keyword. */
export interface AnnexOperationSchema {
  $ref?: string;
  type?: string | string[];
  const?: AnnexSchemaValue;
  enum?: AnnexSchemaValue[];
  properties?: Record<string, AnnexOperationSchema>;
  required?: string[];
  additionalProperties?: boolean | AnnexOperationSchema;
  items?: AnnexOperationSchema;
  anyOf?: AnnexOperationSchema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  description?: string;
}
export interface AnnexOperationAuthRequirement {
  direct: 'paired-pinned-controller';
  reverse: 'active-desktop-network-member';
  revalidate: boolean;
}
export interface AnnexOperationRefusal { status: number; code: string }
/** No entry means no route-specific byte cap, rather than an invented zero/unlimited wire field. */
export interface AnnexOperationSizeLimit { scope: 'request-body' | 'file' | 'total' | 'staged'; bytes: number }
/** Optional desktop bindings; transport refusals preserve the existing client projection. */
export interface AnnexOperationBinding {
  ipcChannel: string;
  preloadMethod: string;
  clientRefusals: Record<string, string>;
  clientFallbackError: string;
}
export interface AnnexOperationDefinition {
  id: string;
  family: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  sinceContractVersion: number;
  phoneUses: boolean;
  auth: AnnexOperationAuthRequirement;
  binding?: AnnexOperationBinding;
  request?: AnnexOperationSchema;
  response: { status: number; body: AnnexOperationSchema };
  refusals: AnnexOperationRefusal[];
  sizeLimits: AnnexOperationSizeLimit[];
}

/** One placeholder per whole segment, matching the existing route-table capture. */
export function annexOperationPathPattern(path: string): RegExp {
  if (/[\s?#\\]/.test(path) || !/^\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9]*\})(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9]*\}))*$/.test(path)) {
    throw new Error(`Invalid operation path template: ${path}`);
  }
  const names = path.match(/\{[^}]+\}/g) ?? [];
  if (new Set(names).size !== names.length) throw new Error(`Repeated path parameter: ${path}`);
  const pattern = path.split('/').map(segment => segment.startsWith('{') ? '([^/?]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return new RegExp(`^${pattern}$`);
}

// Pure JSON literals deliberately keep generation dependency-free and statically reproducible.
export const ANNEX_OPERATION_SCHEMAS: Record<string, AnnexOperationSchema> = {
  "AnnexClientInfo": {
    "type": "object",
    "properties": {
      "app": {
        "type": "string"
      },
      "version": {
        "type": "string"
      },
      "build": {
        "type": "string"
      },
      "platform": {
        "type": "string"
      },
      "protocol": {
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      }
    },
    "required": [],
    "additionalProperties": true
  },
  "Status": {
    "type": "object",
    "properties": {
      "version": {
        "const": "1"
      },
      "deviceName": {
        "type": "string"
      },
      "agentCount": {
        "type": "integer"
      },
      "orchestratorCount": {
        "type": "integer"
      }
    },
    "required": [
      "version",
      "deviceName",
      "agentCount",
      "orchestratorCount"
    ],
    "additionalProperties": true
  },
  "MobileCapabilities": {
    "type": "object",
    "properties": {
      "client": {
        "$ref": "#/$defs/AnnexClientInfo"
      },
      "version": {
        "const": 1
      },
      "epoch": {
        "type": "string"
      },
      "controlAuth": {
        "const": "mtls-pinned-client"
      },
      "controlAvailable": {
        "type": "boolean"
      },
      "commands": {
        "type": "array",
        "items": {
          "type": "string"
        }
      }
    },
    "required": [
      "client",
      "version",
      "epoch",
      "controlAuth",
      "controlAvailable",
      "commands"
    ],
    "additionalProperties": true,
    "description": "Stable bootstrap fields from handleMobileCapabilitiesRoute. Additional feature-specific capability objects retain their existing independent versions and are intentionally open."
  },
  "HostAvailability": {
    "type": "object",
    "properties": {
      "version": {
        "const": 1
      },
      "revision": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "platform": {
        "enum": [
          "darwin",
          "win32",
          "linux",
          "unsupported"
        ]
      },
      "keepAwake": {
        "type": "object",
        "properties": {
          "supported": {
            "type": "boolean"
          },
          "requested": {
            "type": "boolean"
          },
          "active": {
            "type": [
              "boolean",
              "null"
            ]
          }
        },
        "required": [
          "supported",
          "requested",
          "active"
        ],
        "additionalProperties": true
      },
      "startAtLogin": {
        "type": "object",
        "properties": {
          "supported": {
            "type": "boolean"
          },
          "openAtLogin": {
            "type": [
              "boolean",
              "null"
            ]
          },
          "effective": {
            "type": [
              "boolean",
              "null"
            ]
          },
          "status": {
            "enum": [
              "enabled",
              "disabled",
              "requires-approval",
              "not-found",
              "unknown",
              "unavailable",
              "unsupported"
            ]
          }
        },
        "required": [
          "supported",
          "openAtLogin",
          "effective",
          "status"
        ],
        "additionalProperties": true
      }
    },
    "required": [
      "version",
      "revision",
      "platform",
      "keepAwake",
      "startAtLogin"
    ],
    "additionalProperties": true
  },
  "HostAvailabilityChange": {
    "type": "object",
    "properties": {
      "version": {
        "const": 1
      },
      "expectedRevision": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "key": {
        "enum": [
          "keepAwake",
          "startAtLogin"
        ]
      },
      "value": {
        "type": "boolean"
      }
    },
    "required": [
      "version",
      "expectedRevision",
      "key",
      "value"
    ],
    "additionalProperties": false
  },
  "HostAvailabilityResult": {
    "type": "object",
    "properties": {
      "outcome": {
        "enum": [
          "applied",
          "unchanged",
          "unconfirmed"
        ]
      },
      "availability": {
        "$ref": "#/$defs/HostAvailability"
      },
      "reason": {
        "enum": [
          "os-approval-required",
          "os-state-unconfirmed",
          "os-change-unconfirmed"
        ]
      }
    },
    "required": [
      "outcome",
      "availability"
    ],
    "additionalProperties": true
  },
  "SoundPackImportCapabilities": {
    "type": "object",
    "properties": {
      "version": {
        "const": 1
      },
      "supported": {
        "type": "boolean"
      },
      "limits": {
        "type": "object",
        "properties": {
          "fileBytes": {
            "const": 2097152
          },
          "totalBytes": {
            "const": 4194304
          },
          "bodyBytes": {
            "const": 6291456
          },
          "stagedBytes": {
            "const": 16777216
          },
          "reviews": {
            "const": 4
          },
          "receipts": {
            "const": 128
          },
          "reviewMs": {
            "const": 300000
          },
          "receiptMs": {
            "const": 900000
          }
        },
        "required": [
          "fileBytes",
          "totalBytes",
          "bodyBytes",
          "stagedBytes",
          "reviews",
          "receipts",
          "reviewMs",
          "receiptMs"
        ],
        "additionalProperties": true
      }
    },
    "required": [
      "version",
      "supported",
      "limits"
    ],
    "additionalProperties": true
  },
  "SoundPackImportCatalog": {
    "type": "object",
    "properties": {
      "packs": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "packId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 80
            },
            "revision": {
              "anyOf": [
                {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                {
                  "type": "null"
                }
              ]
            },
            "replaceable": {
              "type": "boolean"
            }
          },
          "required": [
            "packId",
            "revision",
            "replaceable"
          ],
          "additionalProperties": true
        },
        "maxItems": 128
      }
    },
    "required": [
      "packs"
    ],
    "additionalProperties": true
  },
  "SoundPackImportMetadata": {
    "type": "object",
    "properties": {
      "name": {
        "type": "string",
        "maxLength": 200
      },
      "author": {
        "type": "string",
        "maxLength": 200
      },
      "description": {
        "type": "string",
        "maxLength": 2000
      }
    },
    "required": [],
    "additionalProperties": false
  },
  "SoundPackImportCommit": {
    "type": "object",
    "properties": {
      "operation": {
        "type": "string"
      },
      "admission": {
        "type": "string"
      }
    },
    "required": [
      "operation",
      "admission"
    ],
    "additionalProperties": false
  },
  "SoundPackImportReceipt": {
    "type": "object",
    "properties": {
      "operation": {
        "type": "string"
      },
      "packId": {
        "type": "string"
      },
      "state": {
        "enum": [
          "pending",
          "completed",
          "refused",
          "unknown"
        ]
      },
      "error": {
        "type": "string"
      }
    },
    "required": [
      "operation",
      "packId",
      "state"
    ],
    "additionalProperties": false
  },
  "SoundPackImportInput": {
    "type": "object",
    "properties": {
      "packId": {
        "type": "string",
        "minLength": 1,
        "maxLength": 80
      },
      "metadata": {
        "$ref": "#/$defs/SoundPackImportMetadata"
      },
      "files": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "event": {
              "enum": [
                "agent-done",
                "error",
                "permission",
                "permission-granted",
                "permission-denied",
                "agent-wake",
                "agent-sleep",
                "agent-focus",
                "notification"
              ]
            },
            "extension": {
              "enum": [
                ".mp3",
                ".wav",
                ".ogg"
              ]
            },
            "data": {
              "type": "string",
              "minLength": 1,
              "maxLength": 2796204,
              "pattern": "^[A-Za-z0-9+/]*={0,2}$"
            }
          },
          "required": [
            "event",
            "extension",
            "data"
          ],
          "additionalProperties": false
        },
        "minItems": 1,
        "maxItems": 9
      },
      "mode": {
        "enum": [
          "create",
          "replace"
        ]
      },
      "expectedRevision": {
        "anyOf": [
          {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "packId",
      "metadata",
      "files",
      "mode",
      "expectedRevision"
    ],
    "additionalProperties": false,
    "description": "Host additionally enforces portable pack IDs, metadata control characters, unique events, canonical base64, decoded byte limits, and mode/revision consistency; JSON Schema is not authorization or admission."
  },
  "SoundPackImportSummary": {
    "type": "object",
    "properties": {
      "packId": {
        "type": "string"
      },
      "metadata": {
        "$ref": "#/$defs/SoundPackImportMetadata"
      },
      "files": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "event": {
              "enum": [
                "agent-done",
                "error",
                "permission",
                "permission-granted",
                "permission-denied",
                "agent-wake",
                "agent-sleep",
                "agent-focus",
                "notification"
              ]
            },
            "extension": {
              "enum": [
                ".mp3",
                ".wav",
                ".ogg"
              ]
            },
            "bytes": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2097152
            }
          },
          "required": [
            "event",
            "extension",
            "bytes"
          ],
          "additionalProperties": true
        }
      },
      "bytes": {
        "type": "integer",
        "minimum": 1,
        "maximum": 4194304
      },
      "digest": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "mode": {
        "enum": [
          "create",
          "replace"
        ]
      },
      "expectedRevision": {
        "anyOf": [
          {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "packId",
      "metadata",
      "files",
      "bytes",
      "digest",
      "mode",
      "expectedRevision"
    ],
    "additionalProperties": true
  },
  "SoundPackImportAdmission": {
    "type": "object",
    "properties": {
      "operation": {
        "type": "string"
      },
      "admission": {
        "type": "string"
      },
      "expiresAt": {
        "type": "integer"
      },
      "summary": {
        "$ref": "#/$defs/SoundPackImportSummary"
      }
    },
    "required": [
      "operation",
      "admission",
      "expiresAt",
      "summary"
    ],
    "additionalProperties": true
  }
};

export const ANNEX_OPERATION_DEFINITIONS: readonly AnnexOperationDefinition[] = [
  {
    "id": "status.read",
    "family": "status",
    "method": "GET",
    "path": "/api/v1/status",
    "sinceContractVersion": 1,
    "phoneUses": true,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": false
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/Status"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      }
    ],
    "sizeLimits": []
  },
  {
    "id": "mobile.capabilities.read",
    "family": "mobile",
    "method": "GET",
    "path": "/api/v1/mobile/capabilities",
    "sinceContractVersion": 1,
    "phoneUses": true,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": false
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/MobileCapabilities"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "client_certificate_required"
      }
    ],
    "sizeLimits": []
  },
  {
    "id": "host-availability.read",
    "binding": {
      "ipcChannel": "annex-client:host-availability",
      "preloadMethod": "hostAvailability",
      "clientRefusals": {
        "404": "availability_not_supported",
        "409": "availability_changed"
      },
      "clientFallbackError": "availability_unconfirmed"
    },
    "family": "host-availability",
    "method": "GET",
    "path": "/api/v1/app/availability",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/HostAvailability"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "availability_authorization_changed"
      },
      {
        "status": 500,
        "code": "availability_unconfirmed"
      }
    ],
    "sizeLimits": []
  },
  {
    "id": "host-availability.change",
    "binding": {
      "ipcChannel": "annex-client:host-availability",
      "preloadMethod": "changeHostAvailability",
      "clientRefusals": {
        "404": "availability_not_supported",
        "409": "availability_changed"
      },
      "clientFallbackError": "availability_unconfirmed"
    },
    "family": "host-availability",
    "method": "PATCH",
    "path": "/api/v1/app/availability",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/HostAvailabilityResult"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "availability_authorization_changed"
      },
      {
        "status": 409,
        "code": "availability_changed"
      },
      {
        "status": 409,
        "code": "availability_unreadable"
      },
      {
        "status": 409,
        "code": "availability_outcome_unknown"
      },
      {
        "status": 422,
        "code": "availability_unsupported"
      },
      {
        "status": 400,
        "code": "invalid_availability_change"
      },
      {
        "status": 500,
        "code": "availability_unconfirmed"
      },
      {
        "status": 400,
        "code": "invalid_body"
      },
      {
        "status": 400,
        "code": "invalid_json"
      },
      {
        "status": 413,
        "code": "too_large"
      }
    ],
    "sizeLimits": [
      {
        "scope": "request-body",
        "bytes": 1048576
      }
    ],
    "request": {
      "$ref": "#/$defs/HostAvailabilityChange"
    }
  },
  {
    "id": "sound-pack-imports.catalog",
    "family": "sound-pack-imports",
    "method": "GET",
    "path": "/api/v1/sound-pack-imports",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/SoundPackImportCatalog"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "sound_pack_authorization_revoked"
      },
      {
        "status": 503,
        "code": "sound_pack_import_unavailable"
      },
      {
        "status": 409,
        "code": "sound_pack_recovery_required"
      },
      {
        "status": 409,
        "code": "sound_pack_storage_needs_attention"
      },
      {
        "status": 409,
        "code": "sound_pack_catalog_too_large"
      }
    ],
    "sizeLimits": []
  },
  {
    "id": "sound-pack-imports.capabilities",
    "family": "sound-pack-imports",
    "method": "GET",
    "path": "/api/v1/sound-pack-imports/capabilities",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/SoundPackImportCapabilities"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "sound_pack_authorization_revoked"
      },
      {
        "status": 503,
        "code": "sound_pack_import_unavailable"
      }
    ],
    "sizeLimits": []
  },
  {
    "id": "sound-pack-imports.review",
    "family": "sound-pack-imports",
    "method": "POST",
    "path": "/api/v1/sound-pack-imports/reviews",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/SoundPackImportAdmission"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "sound_pack_authorization_revoked"
      },
      {
        "status": 503,
        "code": "sound_pack_import_unavailable"
      },
      {
        "status": 429,
        "code": "sound_pack_import_busy"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_clock"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_import"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_metadata"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_file"
      },
      {
        "status": 409,
        "code": "sound_pack_too_large"
      },
      {
        "status": 409,
        "code": "sound_pack_review_expired"
      },
      {
        "status": 409,
        "code": "sound_pack_target_changed"
      },
      {
        "status": 409,
        "code": "sound_pack_recovery_required"
      },
      {
        "status": 409,
        "code": "sound_pack_storage_needs_attention"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_id"
      },
      {
        "status": 400,
        "code": "invalid_sound_pack_import"
      },
      {
        "status": 413,
        "code": "invalid_sound_pack_import"
      }
    ],
    "sizeLimits": [
      {
        "scope": "request-body",
        "bytes": 6291456
      },
      {
        "scope": "file",
        "bytes": 2097152
      },
      {
        "scope": "total",
        "bytes": 4194304
      },
      {
        "scope": "staged",
        "bytes": 16777216
      }
    ],
    "request": {
      "$ref": "#/$defs/SoundPackImportInput"
    }
  },
  {
    "id": "sound-pack-imports.commit",
    "family": "sound-pack-imports",
    "method": "POST",
    "path": "/api/v1/sound-pack-imports/operations",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 202,
      "body": {
        "$ref": "#/$defs/SoundPackImportReceipt"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "sound_pack_authorization_revoked"
      },
      {
        "status": 503,
        "code": "sound_pack_import_unavailable"
      },
      {
        "status": 429,
        "code": "sound_pack_import_busy"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_clock"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_admission"
      },
      {
        "status": 409,
        "code": "sound_pack_review_expired"
      },
      {
        "status": 400,
        "code": "invalid_sound_pack_import"
      },
      {
        "status": 413,
        "code": "invalid_sound_pack_import"
      }
    ],
    "sizeLimits": [
      {
        "scope": "request-body",
        "bytes": 4096
      }
    ],
    "request": {
      "$ref": "#/$defs/SoundPackImportCommit"
    }
  },
  {
    "id": "sound-pack-imports.status",
    "family": "sound-pack-imports",
    "method": "GET",
    "path": "/api/v1/sound-pack-imports/operations/{operation}",
    "sinceContractVersion": 1,
    "phoneUses": false,
    "auth": {
      "direct": "paired-pinned-controller",
      "reverse": "active-desktop-network-member",
      "revalidate": true
    },
    "response": {
      "status": 200,
      "body": {
        "$ref": "#/$defs/SoundPackImportReceipt"
      }
    },
    "refusals": [
      {
        "status": 401,
        "code": "unauthorized"
      },
      {
        "status": 401,
        "code": "peer_not_paired"
      },
      {
        "status": 401,
        "code": "needs_pairing"
      },
      {
        "status": 403,
        "code": "peer_role_not_allowed"
      },
      {
        "status": 500,
        "code": "internal_error"
      },
      {
        "status": 403,
        "code": "sound_pack_authorization_revoked"
      },
      {
        "status": 503,
        "code": "sound_pack_import_unavailable"
      },
      {
        "status": 409,
        "code": "invalid_sound_pack_clock"
      },
      {
        "status": 404,
        "code": "sound_pack_outcome_unknown"
      }
    ],
    "sizeLimits": []
  }
];

/** Runtime derivation and the published catalog share the same definitions. */
export const ANNEX_OPERATIONS = ANNEX_OPERATION_DEFINITIONS;

/** Return all defects, so a catalog change reports every broken declaration together. */
export function validateAnnexOperationDefinitions(
  defs: readonly AnnexOperationDefinition[],
  schemas: Record<string, AnnexOperationSchema> = ANNEX_OPERATION_SCHEMAS,
): string[] {
  const errors: string[] = [], ids = new Set<string>(), routes = new Set<string>();
  function visit(schema: AnnexOperationSchema): void {
    if (schema.$ref !== undefined && (!schema.$ref.startsWith('#/$defs/') || !Object.prototype.hasOwnProperty.call(schemas, schema.$ref.slice(8)))) errors.push(`Unresolved ref: ${schema.$ref}`);
    for (const value of Object.values(schema.properties ?? {})) visit(value);
    if (schema.items) visit(schema.items);
    if (typeof schema.additionalProperties === 'object') visit(schema.additionalProperties);
    for (const value of schema.anyOf ?? []) visit(value);
  }
  for (const schema of Object.values(schemas)) visit(schema);
  for (const def of defs) {
    if (!def.id || ids.has(def.id)) errors.push(`Duplicate or empty id: ${def.id}`);
    ids.add(def.id);
    const route = `${def.method} ${def.path}`;
    if (routes.has(route)) errors.push(`Duplicate route: ${route}`);
    routes.add(route);
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(def.method)) errors.push(`Invalid method: ${route}`);
    try { annexOperationPathPattern(def.path); } catch { /* telemetry-exempt: return declaration diagnostics to the caller. */ errors.push(`Invalid path: ${def.path}`); }
    if (!def.family || !Number.isInteger(def.sinceContractVersion) || def.sinceContractVersion < 1 || def.sinceContractVersion > ANNEX_CONTRACT_VERSION) errors.push(`Invalid version/family: ${def.id}`);
    for (const limit of def.sizeLimits) if (!Number.isSafeInteger(limit.bytes) || limit.bytes < 0) errors.push(`Invalid size limit: ${def.id}`);
    for (const refusal of def.refusals) if (!Number.isInteger(refusal.status) || refusal.status < 400 || refusal.status > 599) errors.push(`Invalid refusal: ${def.id}`);
    if (def.binding && (!def.binding.ipcChannel || !def.binding.preloadMethod || !def.binding.clientFallbackError
      || Object.keys(def.binding.clientRefusals).some(status => !/^[45][0-9]{2}$/.test(status)))) errors.push(`Invalid binding: ${def.id}`);
    if (def.request) visit(def.request);
    visit(def.response.body);
  }
  return errors;
}

/** Recursively sort object keys; array order is part of the declared contract. */
function canonicalize(value: unknown): AnnexSchemaValue {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonicalize(child)]));
  }
  return value as AnnexSchemaValue;
}

/** Serialize with JSON.stringify(buildAnnexOperationsSchema(), null, 2) + '\n'. */
export function buildAnnexOperationsSchema(): AnnexSchemaValue {
  const errors = validateAnnexOperationDefinitions(ANNEX_OPERATION_DEFINITIONS);
  if (errors.length) throw new Error(errors.join('\n'));
  return canonicalize({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contractVersion: ANNEX_CONTRACT_VERSION,
    contractRange: ANNEX_CONTRACT_RANGE,
    operations: [...ANNEX_OPERATION_DEFINITIONS].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    $defs: ANNEX_OPERATION_SCHEMAS,
  });
}
