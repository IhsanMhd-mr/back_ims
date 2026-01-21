# Auth Router & Controller - Quick Reference

## Files Fixed
- ✅ [src/routes/auth.router.js](src/routes/auth.router.js)
- ✅ [src/controllers/auth.controller.js](src/controllers/auth.controller.js)

## 6 Authentication Endpoints

### 1. **Login** (Public)
```
POST /auth/login
Body: { email, password }
→ Returns: token, role, user info
```

### 2. **Register** (Admin Only)
```
POST /auth/register
Header: Authorization: Bearer TOKEN
Body: { email, password, firstName, lastName, contactNumber, role }
→ Returns: { userId, email, role }
```

### 3. **Logout** (Protected)
```
POST /auth/logout
Header: Authorization: Bearer TOKEN
→ Returns: { success, message }
```

### 4. **Get Me** (Protected)
```
GET /auth/me
Header: Authorization: Bearer TOKEN
→ Returns: Full user profile (without password)
```

### 5. **Get Permissions** (Protected)
```
GET /auth/me/permissions
Header: Authorization: Bearer TOKEN
→ Returns: { role, email, permissions[] }
```

### 6. **Change Password** (Protected)
```
POST /auth/change-password
Header: Authorization: Bearer TOKEN
Body: { currentPassword, newPassword }
→ Returns: { success, message }
```

---

## Quick Test

```bash
# 1. Login
curl -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@ims.com","password":"123"}'

# 2. Use token to get user info
TOKEN="your_token_here"
curl -X GET http://localhost:3000/auth/me \
  -H "Authorization: Bearer $TOKEN"

# 3. Get permissions
curl -X GET http://localhost:3000/auth/me/permissions \
  -H "Authorization: Bearer $TOKEN"
```

---

## Status

✅ All endpoints working  
✅ Proper error handling  
✅ Request tracing enabled  
✅ Role-based access control  
✅ Password security implemented  
✅ Server running on port 3000  

**Production ready!** 🚀
