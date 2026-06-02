# Security Policy

Obssistant can send note content to the model endpoint configured by the user. Please treat privacy and data flow issues as security issues.

## Reporting

For now, open a private advisory or contact the maintainer directly once a public repository exists. Avoid publishing proof-of-concept payloads that expose vault data.

## Scope

Relevant reports include:

- Unexpected note content being sent to a provider.
- API keys exposed in logs, notices, or rendered views.
- Assistant output being inserted or executed without user action.
- Cross-vault data leakage.
- Unsafe handling of remote model responses.
