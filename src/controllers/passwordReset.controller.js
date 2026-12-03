import passwordResetService from '../services/passwordReset.service.js';

function sendServiceResponse(res, result) {
  if (result.headers) {
    res.set(result.headers);
  }
  return res.status(result.status).json(result.body);
}

export function createPasswordResetController(service = passwordResetService) {
  const forgotPassword = async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await service.requestPasswordReset({ email: body.email });
      return sendServiceResponse(res, result);
    } catch (error) {
      return next(error);
    }
  };

  const verifyForgotPasswordOtp = async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await service.verifyPasswordResetOtp({
        email: body.email,
        otp: body.otp,
      });
      return sendServiceResponse(res, result);
    } catch (error) {
      return next(error);
    }
  };

  const resetPassword = async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await service.resetPasswordWithToken({
        email: body.email,
        resetToken: body.resetToken,
        newPassword: body.newPassword,
        confirmPassword: body.confirmPassword,
        password: body.password,
      });
      return sendServiceResponse(res, result);
    } catch (error) {
      return next(error);
    }
  };

  return {
    forgotPassword,
    verifyForgotPasswordOtp,
    resetPassword,
  };
}

const defaultController = createPasswordResetController();

export const {
  forgotPassword,
  verifyForgotPasswordOtp,
  resetPassword,
} = defaultController;
