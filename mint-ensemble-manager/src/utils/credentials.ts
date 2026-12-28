/**
 * The two shapes a caller's credential takes in this service, as distinct types.
 *
 * Some calls take the whole `Authorization` header (`Bearer <jwt>`), others the bare token.
 * Both are strings, so one passed where the other belongs compiled, and failed only at run
 * time: the model update handed the graph store a bare token, and every preview answered 401
 * (#555). A function that needs one shape takes its type, and only these functions make them.
 */
declare const bearerHeaderBrand: unique symbol;
declare const rawTokenBrand: unique symbol;

/** The whole `Authorization` header value: `Bearer <jwt>`. */
export type BearerHeader = string & { readonly [bearerHeaderBrand]: true };

/** The bare token, without the `Bearer ` scheme. */
export type RawToken = string & { readonly [rawTokenBrand]: true };

/** The header for a token. */
export function bearerHeaderFor(token: RawToken): BearerHeader {
    return `Bearer ${token}` as BearerHeader;
}

/** The header as a `BearerHeader` when it is `Bearer <token>`; otherwise undefined. */
export function asBearerHeader(header: string | undefined): BearerHeader | undefined {
    return /^Bearer \S+$/.test(header ?? "") ? (header as BearerHeader) : undefined;
}

/** A header already checked to be `Bearer <something>`, by a caller that refuses others. */
export function checkedBearerHeader(header: string): BearerHeader {
    return header as BearerHeader;
}

/** A token already taken out of a checked header. */
export function checkedRawToken(token: string): RawToken {
    return token as RawToken;
}
