export function listTracks(tracks) {
  return tracks.map(({ id, title }) => ({ id, title }));
}
