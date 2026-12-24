import { Request, Response } from "express";
import * as roleService from "../../service/role/role-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { ESCALATION_MESSAGE, canManageRole, exceedsOwnPermissions } from "../../utility/helper/delegation-guard";
import { resolveTenantScope, buildOwnerScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (exceedsOwnPermissions(user, req.body?.permissions)) {
      return res.json(error(ESCALATION_MESSAGE, Enums.ErrorCode.no_access));
    }
    const scope = resolveTenantScope(user, req.body);
    const result = await roleService.create(req.body, { adminId: scope.adminId, merchantId: scope.merchantId }, user.id);

    if (result.errorCode === "invalid") {
      return res.json(missingError([["role_name", true]]));
    }
    if (result.errorCode === "no_permissions") {
      return res.json(error("Select at least one valid permission for this portal.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "duplicate_entry") {
      return res.json(error(Messages.MSG_DUPLICATE_NAME, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(success(Messages.MSG_SUCCESS, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; search?: string; status?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildOwnerScopeFilter(user);
    const result = await roleService.getAll(filter, page, limit, { search: query.search, status: query.status });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getActive = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; search?: string };
    // Paginated + searchable when the caller asks for a page (role picker
    // dropdowns); the plain call still returns every active role.
    if (query.page || query.limit) {
      const page = !query.page || isNaN(Number(query.page)) ? 1 : Math.max(1, Number(query.page));
      const limit = !query.limit || isNaN(Number(query.limit)) ? 50 : Math.max(1, Number(query.limit));
      const result = await roleService.getActivePaged(buildOwnerScopeFilter(user), page, limit, {
        search: typeof query.search === "string" ? query.search : undefined,
      });
      return res.json(pagination(result.result, result.totalCount, page, limit));
    }
    const result = await roleService.getActive(buildOwnerScopeFilter(user));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const result = await roleService.get(req.params.id, buildOwnerScopeFilter(user));
    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (!(await canManageRole(user, req.params.id)) || exceedsOwnPermissions(user, req.body?.permissions)) {
      return res.json(error(ESCALATION_MESSAGE, Enums.ErrorCode.no_access));
    }
    const result = await roleService.update(req.params.id, req.body, buildOwnerScopeFilter(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "no_permissions") {
      return res.json(error("Select at least one valid permission for this portal.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "duplicate_entry") {
      return res.json(error(Messages.MSG_DUPLICATE_NAME, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (!(await canManageRole(user, req.params.id))) {
      return res.json(error(ESCALATION_MESSAGE, Enums.ErrorCode.no_access));
    }
    const result = await roleService.deleteByID(req.params.id, buildOwnerScopeFilter(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "in_use") {
      return res.json(error(Messages.MSG_ROLE_ASSIGN, Enums.ErrorCode.role_assigned));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, getActive, get, update, deleteByID };
