import { handleCloudRequest } from '../config/scripts/cloud/daytona/website-control.mjs'

export default { fetch(request) { return handleCloudRequest(request) } }
