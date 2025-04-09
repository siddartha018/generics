'use server';

import { prisma } from '../../lib/prisma';
import { createClient } from '../../utils/supabase/server';
import OpenAI from 'openai';

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

export interface Medicine {
  id: string;
  brandName: string;
  genericName: string | null;
  manufacturer: string;
  activeIngredients: string[];
  dosage: string;
  minPrice: number;
  maxPrice: number;
  imageUrl: string;
  isGeneric: boolean;
  bioequivalence: boolean | null;
  isVerified: boolean;
  form: string | null;
  packSize: string | null;
  usage: string | null;
  indications: string[];
  contraindications: string[];
  warnings: string[];
  storageInstructions: string | null;
  expiryDate: Date | null;
  mrp: number | null;
  imprintCode: string | null;
  imageQualityScore: number | null;
  composition: Record<string, unknown> | null;
  doctor: {
    user: {
      profile: {
        fullName: string;
      };
    };
  };
}

export async function createMedicine(formData: FormData) {
  try {
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      throw new Error('User not authenticated');
    }

    // Get the user's role and doctor profile
    const currentUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: { doctorProfile: true }
    });

    if (!currentUser) {
      throw new Error('User not found in database');
    }

    if (currentUser.role !== 'DOCTOR') {
      throw new Error('Only doctors can add medicines');
    }

    // If user is a doctor but doesn't have a profile, create one
    let doctor = currentUser.doctorProfile;
    if (!doctor) {
      doctor = await prisma.doctor.create({
        data: {
          userId: user.id,
          imrNumber: 'PENDING',
          registrationYear: new Date().getFullYear(),
          clinicAddress: 'PENDING',
          contactNumber: 'PENDING',
          isVerified: false
        }
      });
    }

    // Get file input
    const imageFile = formData.get('image') as File;
    if (!imageFile) {
      throw new Error('Please select a medicine image');
    }

    // Convert File to base64
    const arrayBuffer = await imageFile.arrayBuffer();
    const base64Image = Buffer.from(arrayBuffer).toString('base64');

    // Analyze image with OpenAI Vision API
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Extract medicine information from this image. Return a JSON object with the following fields:
- medicine_name: The name of the medicine
- brand_name: The brand name of the medicine
- generic_name: The generic name if available
- manufacturer: The manufacturer's name
- composition: Array of objects with ingredient and strength
- form: Tablet, Capsule, Syrup, Injection, etc.
- pack_size: Number of units in the pack
- usage: How to use the medicine
- indications: Array of medical conditions it treats
- contraindications: Array of conditions where it shouldn't be used
- warnings: Array of important warnings
- storage_instructions: How to store the medicine
- expiry_date: Expiry date in YYYY-MM-DD format
- mrp: Maximum Retail Price in INR (₹)
- imprint_code: Any code or marking on the tablet/capsule
- image_quality_score: Score from 0-1 indicating image quality

For price (mrp):
1. First try to find it in the image
2. If not found, estimate based on:
   - Medicine type (generic/branded)
   - Form (tablet/capsule/syrup)
   - Pack size
   - Manufacturer reputation
   - Market average for similar medicines

Return ONLY the JSON object, without any markdown formatting or additional text.`
            },
            {
              type: "image_url",
              image_url: {
                url: `data:image/jpeg;base64,${base64Image}`
              }
            }
          ]
        }
      ],
      max_tokens: 1000
    });

    // Extract JSON from the response
    const content = response.choices[0].message.content;
    if (!content) {
      throw new Error('No content received from OpenAI');
    }

    // Clean the response to ensure it's valid JSON
    const cleanContent = content.replace(/```json\n?|\n?```/g, '').trim();
    const extractedData = JSON.parse(cleanContent);

    // If price is not found in the image, use OpenAI to estimate it
//     if (!extractedData.mrp) {
//       const priceEstimateResponse = await openai.chat.completions.create({
//         model: "gpt-4",
//         messages: [
//           {
//             role: "user",
//             content: `Estimate the price (MRP) for this medicine in INR (₹):
// - Brand Name: ${extractedData.brand_name}
// - Generic Name: ${extractedData.generic_name || 'Not specified'}
// - Form: ${extractedData.form}
// - Pack Size: ${extractedData.pack_size}
// - Manufacturer: ${extractedData.manufacturer}
// - Type: ${formData.get('isGeneric') === 'true' ? 'Generic' : 'Branded'}

// Return ONLY the estimated price as a number without any currency symbol or additional text.`
//           }
//         ],
//         max_tokens: 50
//       });

//       const estimatedPrice = parseFloat(priceEstimateResponse.choices[0].message.content?.trim() || '0');
//       extractedData.mrp = estimatedPrice;
//     }

    // Upload medicine image
    const timestamp = Date.now();
    const fileName = `${timestamp}_${imageFile.name}`;
    const imagePath = `medicines/${fileName}`;

    // First, try to create the bucket if it doesn't exist
    try {
      await supabase.storage.createBucket('medicines', {
        public: true,
        fileSizeLimit: 1024 * 1024 * 5, // 5MB
        allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp']
      });
    } catch {
      // Bucket might already exist, which is fine
      console.log('Bucket creation skipped (might already exist)');
    }

    // Upload the file
    const { error: uploadError } = await supabase.storage
      .from('medicines')
      .upload(imagePath, imageFile, {
        cacheControl: '3600',
        upsert: false
      });

    if (uploadError) {
      console.error('Upload error details:', uploadError);
      throw new Error(`Failed to upload image: ${uploadError.message}`);
    }

    // Get the public URL
    const { data: { publicUrl: imageUrl } } = supabase.storage
      .from('medicines')
      .getPublicUrl(imagePath);

    if (!imageUrl) {
      throw new Error('Failed to get public URL for uploaded image');
    }

    // Create medicine record using Prisma
    const mrp = parseFloat(extractedData.mrp?.toString().replace('₹', '') || '0');
    // Calculate price range (minPrice is 80% of MRP, maxPrice is 120% of MRP)
    const minPrice = Math.round(mrp * 0.8);
    const maxPrice = Math.round(mrp * 1.2);

    const medicine = await prisma.medicine.create({
      data: {
        brandName: extractedData.brand_name || '',
        genericName: extractedData.generic_name || null,
        manufacturer: extractedData.manufacturer || '',
        activeIngredients: extractedData.composition?.map((c: { ingredient: string; strength: string }) => `${c.ingredient} ${c.strength}`) || [],
        dosage: extractedData.form || '',
        minPrice,
        maxPrice,
        imageUrl,
        isGeneric: formData.get('isGeneric') === 'true',
        bioequivalence: formData.get('bioequivalence') === 'true' ? true : formData.get('bioequivalence') === 'false' ? false : null,
        form: extractedData.form || null,
        packSize: extractedData.pack_size ? extractedData.pack_size.toString() : null,
        usage: extractedData.usage || null,
        indications: extractedData.indications || [],
        contraindications: extractedData.contraindications || [],
        warnings: extractedData.warnings || [],
        storageInstructions: extractedData.storage_instructions || null,
        expiryDate: extractedData.expiry_date ? new Date(extractedData.expiry_date) : null,
        mrp,
        imprintCode: extractedData.imprint_code || null,
        imageQualityScore: extractedData.image_quality_score || null,
        composition: extractedData.composition || null,
        doctor: {
          connect: {
            id: doctor.id
          }
        }
      }
    });

    return { success: true, medicine };
  } catch (error) {
    console.error('Error creating medicine:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to create medicine' };
  }
}

export async function getMedicines() {
  try {
    const medicines = await prisma.medicine.findMany({
      include: {
        doctor: {
          include: {
            user: {
              include: {
                profile: {
                  select: {
                    fullName: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return { success: true, medicines };
  } catch (error) {
    console.error('Error fetching medicines:', error);
    return { success: false, error: 'Failed to fetch medicines' };
  }
}

export async function deleteMedicine(medicineId: string) {
  try {
    const supabase = createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return { success: false, error: 'Not authenticated' };
    }

    // Check if user is admin using Prisma
    const adminUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { role: true }
    });

    if (!adminUser || adminUser.role !== 'ADMIN') {
      return { success: false, error: 'Unauthorized' };
    }

    // Get the medicine to delete
    const medicine = await prisma.medicine.findUnique({
      where: { id: medicineId },
      select: { imageUrl: true }
    });

    if (!medicine) {
      return { success: false, error: 'Medicine not found' };
    }

    // Delete the image from storage if it exists
    if (medicine.imageUrl) {
      const { error: storageError } = await supabase.storage
        .from('medicines')
        .remove([medicine.imageUrl.split('/').pop() || '']);

      if (storageError) {
        console.error('Error deleting image from storage:', storageError);
      }
    }

    // Delete the medicine record using Prisma
    await prisma.medicine.delete({
      where: { id: medicineId }
    });

    return { success: true };
  } catch (error) {
    console.error('Error deleting medicine:', error);
    return { success: false, error: 'Failed to delete medicine' };
  }
}

export async function getMedicineById(medicineId: string) {
  try {
    const medicine = await prisma.medicine.findUnique({
      where: { id: medicineId },
      include: {
        doctor: {
          include: {
            user: {
              include: {
                profile: true
              }
            }
          }
        }
      }
    });

    if (!medicine) {
      return {
        success: false,
        error: 'Medicine not found',
        medicine: null
      };
    }

    return {
      success: true,
      medicine,
      error: null
    };
  } catch (error) {
    console.error('Error fetching medicine:', error);
    return {
      success: false,
      error: 'Failed to fetch medicine',
      medicine: null
    };
  }
} 