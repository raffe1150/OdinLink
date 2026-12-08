/** Synthetic reproduction of the positive Page-token evidence in the audit. */
export function messengerPageToken(profileId: string, appId: string) {
  return {
    is_valid: true,
    type: 'PAGE',
    app_id: appId,
    profile_id: profileId,
    scopes: ['pages_messaging'],
    granular_scopes: [{ scope: 'pages_messaging' }],
    expires_at: 0,
    data_access_expires_at: 0,
  };
}
