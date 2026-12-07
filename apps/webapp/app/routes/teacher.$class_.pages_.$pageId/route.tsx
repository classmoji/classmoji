// Re-export from the admin route, whose loader allows ['OWNER', 'TEACHER'] and
// frames the pages editor in the webapp's own layout. It exports no action.
export { loader, default } from '../admin.$class.pages_.$pageId/route';
