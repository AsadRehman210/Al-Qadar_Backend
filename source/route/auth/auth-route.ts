import { Router } from "express";
import { login, me, logout, forgotPassword, verifyOtp, resetPassword } from "../../controller/auth/auth-controller";
import { verifyToken } from "../../../middleware/auth";
import { loginLimiter, forgotPasswordLimiter, verifyOtpLimiter, resetPasswordLimiter } from "../../../middleware/rate-limit";

const authRoute = Router();

authRoute
  .post("/login", loginLimiter, login)
  .get("/me", verifyToken, me)
  .post("/logout", verifyToken, logout)
  .post("/forgot-password", forgotPasswordLimiter, forgotPassword)
  .post("/verify-otp", verifyOtpLimiter, verifyOtp)
  .post("/reset-password", resetPasswordLimiter, resetPassword);

export default authRoute;
