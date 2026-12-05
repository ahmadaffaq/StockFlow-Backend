const express = require('express');
const multer = require('multer');
const cloudinary = require('../utils/cloudinary');
const { auth } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
const router = express.Router();
router.use(auth, tenantScope);

const storage = multer.memoryStorage();
const acceptedMimeTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);
const upload = multer({ 
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!acceptedMimeTypes.has(file.mimetype)) return callback(new Error('Unsupported file type'));
    callback(null, true);
  }
});

// Upload endpoint for both admins and sellers (for payment proofs, product images, etc.)
router.post('/', auth, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });
    
    // Determine resource type based on file mime type
    const isImage = req.file.mimetype.startsWith('image/');
    const isPDF = req.file.mimetype === 'application/pdf';
    const isDocument = req.file.mimetype.includes('document') || 
                       req.file.mimetype.includes('msword') || 
                       req.file.mimetype.includes('spreadsheet') ||
                       req.file.mimetype.includes('presentation');
    
    let resourceType = 'image'; // default
    if (isImage) {
      resourceType = 'image';
    } else if (isPDF || isDocument) {
      resourceType = 'raw'; // For PDFs and documents
    } else {
      resourceType = 'auto'; // Let Cloudinary decide
    }
    
    // Use a Promise to handle upload_stream
    const uploadToCloudinary = () => {
      return new Promise((resolve, reject) => {
        const uploadOptions = { 
          resource_type: resourceType,
          folder: `inventory/${req.user.tenantId}`
        };
        
        const stream = cloudinary.uploader.upload_stream(uploadOptions, (error, result) => {
          if (error) return reject(error);
          resolve(result);
        });
        stream.end(req.file.buffer);
      });
    };
    const result = await uploadToCloudinary();
    res.json({ url: result.secure_url });
  } catch (err) {
    res.status(500).json({
      message: 'File upload failed',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

module.exports = router;
